/**
 * Generate a llama-swap gateway config.yaml from a composer assignment.
 *
 * The assignment IS the full desired state, so the generated file contains only
 * the bricks that should be serving — one model entry per brick, routed to the
 * node/port it runs on. Each cmd has the idempotency guard used across the
 * hand-written config so llama-swap ADOPTS an already-running model (skips the
 * start) instead of reloading it, then attaches a health keeper. Groups are
 * derived from node placement (spark1 = swap, spark2 = co-resident).
 *
 * @param {import('./ModelCatalog.js').ModelCatalog} catalog
 * @param {Record<string,string[]>} assignment  { nodeId: [modelId,...] }
 * @param {{onDemand?: boolean}} [opts]  onDemand=false advertises only the
 *   assigned bricks, so the composer is the only way to change models
 * @returns {string} YAML
 */
import fs from "node:fs";
import { allocateNode } from "./nodeAlloc.js";

/**
 * Write the llama-swap config only when its content changed. llama-swap runs
 * with -watch-config, so any write — even of identical bytes — triggers a
 * reload that stops every running model.
 * @param {string} file
 * @param {string} content
 * @returns {boolean} true when the file was written
 */
export function writeConfigIfChanged(file, content) {
  let current = null;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch {
    /* missing: write it */
  }
  if (current === content) return false;
  fs.writeFileSync(file, content);
  return true;
}

/** Modalities llama-swap's capabilities.in/out accept. */
const LLAMA_SWAP_MODALITIES = new Set(["text", "audio", "image"]);

export function generateLlamaSwapConfig(catalog, assignment, { onDemand = true } = {}) {
  // Per-model gpu-util. Apply used to inject this as env at spawn time, but when
  // llama-swap starts a model on demand there is no Apply in the loop — so the
  // value has to live in the generated command. Assigned models get the
  // allocator's co-residence-aware util; an unassigned model loaded cold gets
  // its own ceiling, since nothing else is on the node.
  const utilByModel = {};
  for (const node of Object.keys(assignment || {})) {
    const alloc = allocateNode(catalog, node, assignment[node] || []);
    for (const [id, info] of Object.entries(alloc.perModel || {})) {
      if (info.util != null) utilByModel[id] = info.util;
    }
  }
  // EVERY catalog brick gets an entry, not just the assigned ones: the gateway is
  // the on-demand front door (LM Studio / Ollama style), so a client must be able
  // to ask for any model and have llama-swap load it. The assignment no longer
  // decides visibility — it only decides WHERE a model that can run on either
  // node is routed. Unassigned models simply start cold on first request.
  //
  // With onDemand=false (settings.gatewayOnDemand) that front door is closed:
  // only assigned bricks are advertised, so a client asking for any other model
  // gets "model not found" instead of evicting what is serving. Models then
  // change only when someone Applies a new assignment in the composer.
  const placedOn = {};
  for (const node of Object.keys(assignment || {})) {
    for (const id of assignment[node] || []) if (!placedOn[id]) placedOn[id] = node;
  }
  // Interchangeable recipes of one model (e.g. GLM 1104 dual and 1210 single)
  // serve the same name so clients never notice which one runs. A gateway
  // can advertise a name only once: the assigned brick wins, else the first
  // in catalog order.
  const servedOf = (model, node) =>
    model.launch?.[node]?.ready?.servedModel || model.servedModel || model.id;
  const placedNames = new Set(
    Object.entries(placedOn).map(([id, node]) => {
      const m = catalog.models.find((x) => x.id === id);
      return m ? servedOf(m, m.placement === "dual" ? Object.keys(m.launch || {})[0] : node) : id;
    })
  );
  const seenNames = new Set();
  const bricks = [];
  for (const model of catalog.models) {
    if (!onDemand && !placedOn[model.id]) continue;
    const eligible = Array.isArray(model.nodes) ? model.nodes : Object.keys(model.launch || {});
    // dual bricks always launch from their head node; others honour the
    // assignment when present, else fall back to their first eligible node.
    const launchNode =
      model.placement === "dual"
        ? Object.keys(model.launch || {})[0]
        : placedOn[model.id] || eligible[0];
    const spec = model.launch?.[launchNode];
    const ready = spec?.ready;
    if (!spec || !ready) continue;
    // `gateway:false` bricks are not OpenAI chat backends (jeff serves
    // /v1/systemone only), so llama-swap could neither health-check nor proxy
    // them; advertising one would hand clients a model that 404s. The composer
    // starts them directly instead — see ComposerManager's directUnits.
    // Exception: `gatewayUpstream` bricks (clef-2) are still started directly
    // but emitted UNLISTED, so the AI Gateway — which reaches only llama-swap on
    // spark1, not spark2's private link — can relay their own API through
    // llama-swap's /upstream/<served>/… route.
    if (model.gateway === false && !model.gatewayUpstream) continue;
    const name = servedOf(model, launchNode);
    if (seenNames.has(name) || (!placedOn[model.id] && placedNames.has(name))) continue;
    seenNames.add(name);
    bricks.push({ model, node: launchNode, launchNode, spec, ready });
  }

  const shArgs = (a) => (Array.isArray(a) ? a : []).join(" ").trim();
  // Escape for a double-quoted YAML scalar (descriptions are free text).
  const yamlStr = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const envPrefix = (env) =>
    env && typeof env === "object"
      ? Object.entries(env)
          .map(([k, v]) => `${k}=${v}`)
          .join(" ")
      : "";

  // A remote command string for the given launch node (ssh via the node's host).
  const withUtil = (env, util) =>
    util != null ? { ...(env || {}), GPU_UTIL: Number(util).toFixed(3) } : env;
  const remote = (spec, actionSpec, util) => {
    const parts = [envPrefix(withUtil(spec.env, util)), actionSpec.cmd, shArgs(actionSpec.args)].filter(Boolean);
    return `\${ssh2} "${parts.join(" ")}"`;
  };
  const local = (spec, actionSpec, util) => {
    const parts = [envPrefix(withUtil(spec.env, util)), actionSpec.cmd, shArgs(actionSpec.args)].filter(Boolean);
    return parts.join(" ");
  };

  const lines = [];
  lines.push("# GENERATED by sparkDash composer — edits are overwritten on the next Apply.");
  lines.push("healthCheckTimeout: 900");
  lines.push("logLevel: info");
  lines.push("");
  lines.push("macros:");
  lines.push(
    '  "ssh2": "ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 Spark2"'
  );
  lines.push("");
  lines.push("models:");

  const exclusiveMembers = [];   // whole-node models (dual / node-hogging)
  const sharedMembers = [];      // models that can co-reside
  const priorities = [];         // [served, swapPriority] — catalog `swapPriority`
  // The composer verified the assigned bricks fit together. When that set holds
  // a whole-node model beside others (GLM on spark1 + Inkling on spark2), giving
  // each its own exclusive group would make llama-swap stop one (cmdStop =
  // stop.sh) whenever the other is requested — so they share one group instead.
  const isWhole = (m, node) =>
    m.placement === "dual" || Number(m.weightGB) > (catalog.nodeBudgetGB(node) || 113) * 0.75;
  const placedBricks = bricks.filter((b) => placedOn[b.model.id]);
  const composedSet =
    placedBricks.length > 1 && placedBricks.some((b) => isWhole(b.model, b.launchNode));
  const composedMembers = [];

  for (const b of bricks) {
    const served = b.ready.servedModel || b.model.servedModel || b.model.id;
    if (Number.isInteger(b.model.swapPriority) && b.model.swapPriority !== 0) {
      priorities.push([served, b.model.swapPriority]);
    }
    const host = b.ready.host || "127.0.0.1";
    const port = b.ready.port;
    const base = `http://${host}:${port}`;
    const guard = `curl -fsS --max-time 4 ${base}/v1/models 2>/dev/null | grep -qF ${served}`;
    const keeper = `while curl -fsS --max-time 5 ${base}/v1/models >/dev/null 2>&1; do sleep 15; done`;
    const util =
      utilByModel[b.model.id] != null
        ? utilByModel[b.model.id]
        : Number(b.model.maxUtil) > 0
          ? Number(b.model.maxUtil)
          : null;
    // Launcher models start through the dashboard, which owns the room check:
    // a start that would have to stop other models is refused with 409 ("no
    // room") rather than evicting behind the user's back, so this exits 1.
    // The start returns as soon as the job is spawned, so wait for the API
    // (bounded by healthCheckTimeout) before handing over to the keeper.
    const isLauncher = b.spec.target === "launcher";
    const startCmd = isLauncher
      ? `curl -fsS -X POST "${b.spec.gatewayStart}" >/dev/null || exit 1; for i in $(seq 1 180); do curl -fsS --max-time 4 ${base}/v1/models >/dev/null 2>&1 && break; sleep 5; done`
      : b.spec.target === "ssh"
        ? remote(b.spec, b.spec.start, util)
        : local(b.spec, b.spec.start, util);
    const stopCmd = isLauncher
      ? `curl -fsS -X POST "${b.spec.gatewayStop}" >/dev/null`
      : b.spec.target === "ssh"
        ? remote(b.spec, b.spec.stop)
        : local(b.spec, b.spec.stop);

    // Free-memory guard. llama-swap models exclusivity, not capacity: within a
    // co-resident group it will start a model the node cannot hold, vLLM then
    // dies at engine init and the container crash-loops. deploy/memcheck.sh
    // turns that into one clean refusal. (A script, not inline awk: this cmd is
    // wrapped in `bash -c '...'` and an awk program's quotes would break it.)
    const needGB = Math.max(0, Math.round(Number(b.model.weightGB) || 0));
    const MEMCHECK = "/home/eric/sparkDash/deploy/memcheck.sh";
    // A dual brick holds weightGB on EVERY node, so guard both: memcheck is also
    // what drops the page cache, and GLM's InstantTensor loader sizes its buffer
    // from the MIN free memory across ranks — a cache-full worker alone failed
    // the boot on 2026-09-24 ("buffer_size ... exceeds device memory budget").
    const localGuard = `${MEMCHECK} ${needGB} || exit 1; `;
    const remoteGuard = `\${ssh2} "${MEMCHECK} ${needGB}" || exit 1; `;
    const memGuard =
      needGB <= 0 || isLauncher
        ? ""
        : b.model.placement === "dual"
          ? localGuard + remoteGuard
          : b.spec.target === "ssh"
            ? remoteGuard
            : localGuard;

    lines.push(`  "${served}":`);
    lines.push(`    cmd: bash -c '${guard} || { ${memGuard}${startCmd}; }; ${keeper}'`);
    // llama-swap runs cmdStop for every loaded model whenever it reloads this
    // file, and any Apply that changes it (e.g. adding a model to spark2) would
    // then stop models on the other nodes too. An ASSIGNED brick's lifecycle is
    // the composer's — it stops what leaves the assignment itself — so it gets
    // no cmdStop: llama-swap just SIGTERMs its keeper, the recipe keeps
    // serving, and the cmd's idempotency guard re-adopts it on the next load.
    // Unassigned on-demand bricks keep a REAL cmdStop so llama-swap can evict
    // them before starting another. Wrapped in `bash -c` because llama-swap
    // execs without a shell, so a bare `VAR=x cmd` form would fail with
    // "executable file not found".
    if (!placedOn[b.model.id]) lines.push(`    cmdStop: bash -c '${stopCmd || "true"}'`);
    lines.push(`    proxy: "${base}"`);
    if (b.model.gatewayUpstream) {
      lines.push("    unlisted: true");
      lines.push(`    checkEndpoint: ${b.ready.endpoint || "/v1/models"}`);
    } else {
      lines.push("    checkEndpoint: /v1/models");
    }

    // Advertise the model's real capabilities on GET /v1/models. llama-swap
    // SYNTHESISES that response from this config rather than proxying the
    // backend's, so without these a client sees no context limit or modality
    // and cannot size requests (vLLM's own max_model_len never reaches it).
    // `capabilities.context` surfaces as top-level `context_length`.
    const m = b.model;
    if (m.displayName) lines.push(`    name: "${yamlStr(m.displayName)}"`);
    if (m.description) lines.push(`    description: "${yamlStr(m.description)}"`);
    // llama-swap rejects the WHOLE file on an unknown modality ("video" for the
    // Qwen3.8 bricks), keeping its old config, so a new model never became
    // loadable. Advertise only what it accepts; the catalog keeps the truth.
    const known = (xs) => (Array.isArray(xs) ? xs : []).filter((x) => LLAMA_SWAP_MODALITIES.has(x));
    const ins = known(m.inputs).length ? known(m.inputs) : ["text"];
    const outs = known(m.outputs).length ? known(m.outputs) : ["text"];
    lines.push("    capabilities:");
    lines.push(`      in: [${ins.join(", ")}]`);
    lines.push(`      out: [${outs.join(", ")}]`);
    // Only assert tool calling where a tool parser is actually configured;
    // omitted when unverified rather than guessed.
    if (typeof m.tools === "boolean") lines.push(`      tools: ${m.tools}`);
    if (Number(m.maxContext) > 0) lines.push(`      context: ${Number(m.maxContext)}`);
    lines.push("    metadata:");
    lines.push(`      node: ${b.launchNode}`);
    lines.push(`      port: ${port}`);
    if (m.backend) lines.push(`      backend: ${m.backend}`);
    if (m.quant) lines.push(`      quantization: "${yamlStr(m.quant)}"`);
    if (Number(m.weightGB) > 0) lines.push(`      weightsGB: ${Number(m.weightGB)}`);
    lines.push(`      placement: ${m.placement === "dual" ? "dual (both nodes, TP=2)" : "single"}`);
    lines.push("");

    // Whole-node models (dual TP=2, or a single brick whose floor claims most of
    // the budget) conflict with everything, so each gets its own exclusive group.
    // Everything else shares one co-resident group.
    const wholeNode = isWhole(b.model, b.launchNode);
    if (composedSet) {
      if (placedOn[b.model.id]) composedMembers.push(served);
      else if (wholeNode) exclusiveMembers.push(served);
      else sharedMembers.push(served);
    } else if (wholeNode) exclusiveMembers.push(served);
    else sharedMembers.push(served);
  }

  // On-demand swapping, LM Studio / Ollama style: a request for an unloaded
  // model loads it, evicting whatever conflicts.
  //   whole-node model -> own group, exclusive:true  => unloads every other group
  //   co-residable set -> one group, swap:false      => they run together,
  //                       exclusive:true             => but evict a whole-node model
  // llama-swap's own default (no group) is swap+exclusive per model, which would
  // forbid the co-residence the composer validates — hence the explicit groups.
  lines.push("groups:");
  for (const served of exclusiveMembers) {
    lines.push(`  "whole-node:${served}":`);
    lines.push("    swap: true");
    lines.push("    exclusive: true");
    lines.push("    members:");
    lines.push(`      - "${served}"`);
  }
  if (composedMembers.length) {
    lines.push('  "composed":');
    lines.push("    swap: false");
    lines.push("    exclusive: true");
    lines.push("    members:");
    for (const m of composedMembers) lines.push(`      - "${m}"`);
  }
  if (sharedMembers.length) {
    lines.push('  "co-resident":');
    lines.push("    swap: false");
    lines.push("    exclusive: true");
    lines.push("    members:");
    for (const m of sharedMembers) lines.push(`      - "${m}"`);
  }
  lines.push("");

  // Queue order when requests wait on a swap: higher priority is served first.
  // It only reorders the waiting queue — a running model is still evicted once idle.
  if (priorities.length) {
    lines.push("routing:");
    lines.push("  scheduler:");
    lines.push("    settings:");
    lines.push("      fifo:");
    lines.push("        priority:");
    for (const [served, p] of priorities) lines.push(`          "${served}": ${p}`);
    lines.push("");
  }

  return lines.join("\n");
}
