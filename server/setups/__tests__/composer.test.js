import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { validateAssignment, ComposerManager, staleGatewayModels } from "../ComposerManager.js";
import { generateLlamaSwapConfig, writeConfigIfChanged } from "../llamaSwapGen.js";
import { ModelCatalog } from "../ModelCatalog.js";
import { ModelStats } from "../ModelStats.js";

// Minimal in-test catalog so validation tests don't depend on models.json values.
function makeCatalog({ budget = 100, cap = 128 } = {}) {
  const models = {
    big1: { id: "big1", displayName: "Big 1", placement: "single", nodes: ["spark1"], ramGB: 90, port: 8000 },
    big2: { id: "big2", displayName: "Big 2", placement: "single", nodes: ["spark1"], ramGB: 90, port: 8000 },
    either: { id: "either", displayName: "Either", placement: "single", nodes: ["spark1", "spark2"], ramGB: 40, port: 8000 },
    a8000: { id: "a8000", displayName: "A", placement: "single", nodes: ["spark2"], ramGB: 30, port: 8000 },
    b8001: { id: "b8001", displayName: "B", placement: "single", nodes: ["spark2"], ramGB: 30, port: 8001 },
    dual: { id: "dual", displayName: "Dual", placement: "dual", nodes: ["spark1", "spark2"], ramGB: 80, port: 8000 },
  };
  return {
    getModel: (id) => models[id] || null,
    nodeBudgetGB: () => budget,
    nodeCapacityGB: () => cap,
  };
}

test("valid single-per-node assignment passes", () => {
  const r = validateAssignment(makeCatalog(), { spark1: ["big1"], spark2: ["a8000"] });
  assert.equal(r.ok, true);
  assert.equal(r.errors.length, 0);
  assert.equal(r.perNode.spark1.ramUsed, 90);
});

test("RAM over budget is rejected", () => {
  const r = validateAssignment(makeCatalog({ budget: 100 }), { spark1: ["big1", "big2"] });
  assert.equal(r.ok, false);
  assert.equal(r.perNode.spark1.over, true);
  // nodeAlloc reports the specific reason: two 90 GB fixed bricks can't be
  // water-filled into a 100 GB budget, so it fails on weights before util.
  assert.match(r.errors.join(" "), /over budget|weights don't fit/);
});

test("same-port collision on a node is rejected", () => {
  const r = validateAssignment(makeCatalog({ budget: 500 }), { spark1: ["big1", "big2"] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /Port 8000 conflict/);
});

test("different ports co-reside (OCR+Extract pattern)", () => {
  const r = validateAssignment(makeCatalog(), { spark2: ["a8000", "b8001"] });
  assert.equal(r.ok, true);
  assert.equal(r.perNode.spark2.ramUsed, 60);
});

test("node-affinity violation is rejected", () => {
  const r = validateAssignment(makeCatalog(), { spark1: ["a8000"] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /can't run on spark1/);
});

test("a brick eligible on either node is accepted on both", () => {
  assert.equal(validateAssignment(makeCatalog(), { spark1: ["either"] }).ok, true);
  assert.equal(validateAssignment(makeCatalog(), { spark2: ["either"] }).ok, true);
});

test("dual model must occupy both nodes exclusively", () => {
  // Valid: dual on both nodes, alone.
  assert.equal(validateAssignment(makeCatalog(), { spark1: ["dual"], spark2: ["dual"] }).ok, true);
  // Invalid: dual only on one node.
  assert.equal(validateAssignment(makeCatalog(), { spark1: ["dual"] }).ok, false);
  // Invalid: dual sharing a node with another model.
  const r = validateAssignment(makeCatalog({ budget: 500 }), { spark1: ["dual"], spark2: ["dual", "a8000"] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /to itself/);
});

test("unknown model id is rejected", () => {
  const r = validateAssignment(makeCatalog(), { spark1: ["nope"] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /Unknown model/);
});

// Brick ids, ports and served names change as deployments evolve. Pinning them
// here only produced failures that tracked catalog edits rather than real
// regressions, so the real-catalog tests assert the INVARIANTS and derive every
// expected value from the catalog itself.
const reEsc = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const gatewayBrickOn = (cat, node, skip) =>
  cat.models.find(
    (m) =>
      m !== skip &&
      m.placement !== "dual" &&
      m.gateway !== false &&
      m.launch?.[node]?.ready?.port
  );

test("real catalog loads the seeded bricks", () => {
  const cat = new ModelCatalog();
  assert.ok(cat.models.length > 0, "catalog should load at least one brick");
  for (const m of cat.models) {
    assert.ok(m.id, "every brick needs an id");
    assert.ok(m.launch && Object.keys(m.launch).length, `${m.id} needs a launch block`);
    for (const [node, spec] of Object.entries(m.launch)) {
      assert.ok(spec.start?.cmd, `${m.id}@${node} needs a start command`);
      assert.ok(spec.ready?.port, `${m.id}@${node} needs a ready probe`);
    }
  }
  assert.equal(cat.nodeBudgetGB("spark1"), cat.nodeCapacityGB("spark1") - cat.reserveGB());
});

test("generated llama-swap config routes bricks to their nodes", () => {
  const cat = new ModelCatalog();
  const m1 = gatewayBrickOn(cat, "spark1");
  const m2 = gatewayBrickOn(cat, "spark2", m1);
  assert.ok(m1 && m2, "catalog needs a gateway brick runnable on each node");

  const yaml = generateLlamaSwapConfig(cat, { spark1: [m1.id], spark2: [m2.id] });
  for (const [m, node] of [
    [m1, "spark1"],
    [m2, "spark2"],
  ]) {
    const ready = m.launch[node].ready;
    const served = ready.servedModel || m.servedModel || m.id;
    assert.match(yaml, new RegExp(`"${reEsc(served)}":`), `${m.id} should be advertised`);
    assert.match(
      yaml,
      new RegExp(`proxy: "http://${reEsc(ready.host)}:${ready.port}"`),
      `${m.id} should proxy to its ${node} endpoint`
    );
  }
  assert.match(yaml, /groups:/);
});

test("with onDemand off, only the assigned bricks are advertised", () => {
  // The composer must be the only way to change models: a client asking the
  // gateway for an unassigned model has to be refused, not served by evicting
  // the model that was applied. On-demand (the default) keeps every brick.
  const cat = new ModelCatalog();
  const m1 = gatewayBrickOn(cat, "spark1");
  assert.ok(m1, "catalog needs a gateway brick runnable on spark1");
  // Same launch-node rule as the generator for an unassigned brick.
  const servedOf = (m) => {
    const eligible = Array.isArray(m.nodes) ? m.nodes : Object.keys(m.launch || {});
    const node = m.placement === "dual" ? Object.keys(m.launch || {})[0] : eligible[0];
    return m.launch?.[node]?.ready?.servedModel || m.servedModel || m.id;
  };
  const others = cat.models.filter(
    (m) => m.id !== m1.id && m.gateway !== false && servedOf(m) !== servedOf(m1)
  );
  assert.ok(others.length, "catalog needs a second gateway brick");

  const pinned = generateLlamaSwapConfig(cat, { spark1: [m1.id] }, { onDemand: false });
  assert.match(pinned, new RegExp(`"${reEsc(servedOf(m1))}":`), "the assigned brick stays advertised");
  for (const m of others) {
    assert.doesNotMatch(pinned, new RegExp(`^  "${reEsc(servedOf(m))}":`, "m"), `${m.id} must not be loadable on demand`);
  }

  const onDemand = generateLlamaSwapConfig(cat, { spark1: [m1.id] });
  assert.ok(
    others.some((m) => new RegExp(`^  "${reEsc(servedOf(m))}":`, "m").test(onDemand)),
    "by default unassigned bricks remain loadable on demand"
  );
});

test("two recipes serving one model name are advertised once, routed to the assigned one", () => {
  // GLM 1104 (dual) and 1210 (single) both serve "GLM-5.3-Flash" so clients
  // never change; a duplicate YAML key would break llama-swap, and routing the
  // name to the unassigned recipe would load the wrong one.
  const mk = (id, placement, port) => ({
    id, placement, nodes: ["spark1", "spark2"], servedModel: "Same-Model", port, weightGB: 100,
    launch: {
      spark1: { target: "local", start: { cmd: `/x/${id}/start.sh` }, stop: { cmd: `/x/${id}/stop.sh` },
        ready: { host: "127.0.0.1", port, servedModel: "Same-Model" } },
    },
  });
  const cat = {
    models: [mk("dual-recipe", "dual", 8888), mk("single-recipe", "single", 8889)],
    getModel: (id) => cat.models.find((m) => m.id === id) || null,
    nodeBudgetGB: () => 113,
    nodeCapacityGB: () => 121,
    reserveGB: () => 8,
  };
  const count = (y) => (y.match(/^ {2}"Same-Model":/gm) || []).length;

  const assigned = generateLlamaSwapConfig(cat, { spark1: ["single-recipe"] });
  assert.equal(count(assigned), 1);
  assert.match(assigned, /proxy: "http:\/\/127\.0\.0\.1:8889"/);
  assert.doesNotMatch(assigned, /:8888"/);

  const idle = generateLlamaSwapConfig(cat, {});
  assert.equal(count(idle), 1);
  assert.match(idle, /proxy: "http:\/\/127\.0\.0\.1:8888"/, "first in catalog order when none is assigned");
});

test("whole-node models assigned to different nodes share one non-swapping group", () => {
  // GLM on spark1 + Inkling on spark2 each take a whole node. Separate exclusive
  // groups would make llama-swap run one's cmdStop (stop.sh) whenever the other
  // is requested, so they would keep killing each other although the composer
  // verified they fit side by side.
  const mk = (id, node, port, weightGB) => ({
    id, placement: "single", nodes: [node], servedModel: id, port, weightGB,
    launch: {
      [node]: { target: "local", start: { cmd: `/x/${id}/start.sh` }, stop: { cmd: `/x/${id}/stop.sh` },
        ready: { host: "127.0.0.1", port, servedModel: id } },
    },
  });
  const cat = {
    models: [mk("big-a", "spark1", 8889, 110), mk("big-b", "spark2", 8010, 100), mk("other-big", "spark1", 8000, 100)],
    getModel: (id) => cat.models.find((m) => m.id === id) || null,
    nodeBudgetGB: () => 113,
    nodeCapacityGB: () => 121,
    reserveGB: () => 8,
  };
  const groupOf = (y, name) => {
    const groups = y.slice(y.indexOf("groups:")).split(/\n(?= {2}")/);
    return groups.find((g) => g.includes(`- "${name}"`));
  };
  const y = generateLlamaSwapConfig(cat, { spark1: ["big-a"], spark2: ["big-b"] });
  const g = groupOf(y, "big-a");
  assert.ok(g && g.includes('- "big-b"'), "both assigned models in one group");
  assert.match(g, /swap: false/);
  // An unassigned whole-node model still swaps them out on demand.
  assert.match(groupOf(y, "other-big"), /swap: true\n {4}exclusive: true/);
  // A lone whole-node model keeps its own exclusive group.
  const lone = generateLlamaSwapConfig(cat, { spark1: ["big-a"] }, { onDemand: false });
  assert.match(lone, /"whole-node:big-a":/);
});

test("a gateway:false brick is kept out of the llama-swap config", () => {
  // jeff answers /v1/systemone only — llama-swap could neither health-check nor
  // proxy it, so advertising it would hand clients a model that 404s. The
  // composer starts those directly instead.
  const cat = new ModelCatalog();
  const direct = cat.models.find((m) => m.gateway === false && !m.gatewayUpstream);
  if (!direct) return; // no such brick in the catalog right now
  const node = Object.keys(direct.launch)[0];
  const yaml = generateLlamaSwapConfig(cat, { [node]: [direct.id] });
  const served = direct.servedModel || direct.id;
  assert.doesNotMatch(yaml, new RegExp(`"${reEsc(served)}":`));
});

test("a gatewayUpstream brick is relayed by llama-swap but never listed as a chat model", () => {
  // clef-2 serves /v1/systemone on spark2's private link, which the AI Gateway
  // cannot reach — only llama-swap on spark1 is. llama-swap's /upstream/<name>/…
  // route is the relay, so the brick must be in the config, but unlisted: a
  // client picking it from /v1/models for chat would only get 404s.
  const mk = (extra) => ({
    id: "clef", placement: "single", nodes: ["spark2"], servedModel: "clef", port: 8012, weightGB: 46, gateway: false,
    launch: {
      spark2: { target: "ssh", host: "Spark2", start: { cmd: "/x/start" }, stop: { cmd: "/x/stop" },
        ready: { host: "10.100.72.1", port: 8012, servedModel: "clef", endpoint: "/health", match: "model" } },
    },
    ...extra,
  });
  const catOf = (m) => ({
    models: [m],
    getModel: (id) => (id === m.id ? m : null),
    nodeBudgetGB: () => 113,
    nodeCapacityGB: () => 121,
  });
  const relayed = generateLlamaSwapConfig(catOf(mk({ gatewayUpstream: true })), { spark2: ["clef"] });
  const block = relayed.slice(relayed.indexOf('  "clef":'), relayed.indexOf("groups:"));
  assert.match(block, /proxy: "http:\/\/10\.100\.72\.1:8012"/);
  assert.match(block, /unlisted: true/);
  assert.match(block, /checkEndpoint: \/health/, "it has no chat API, so probe its own health path");

  const plain = generateLlamaSwapConfig(catOf(mk({})), { spark2: ["clef"] });
  assert.doesNotMatch(plain, /"clef":/, "without the flag a gateway:false brick stays out");
});

test("an Apply does not treat a relayed gatewayUpstream brick as stale", () => {
  // llama-swap has only an unload-ALL endpoint: one 'stale' name made every
  // Apply drop GLM and Inkling from the gateway just because clef-2 (started
  // directly, relayed by llama-swap) was not in the chat-model list.
  const unit = (id, model) => ({ id, model: { servedModel: id, ...model }, spec: { ready: { servedModel: id } } });
  const desired = [unit("glm", {}), unit("clef", { gateway: false, gatewayUpstream: true }), unit("jeff", { gateway: false })];
  assert.deepEqual(staleGatewayModels(["glm", "clef"], desired), []);
  assert.deepEqual(staleGatewayModels(["glm", "old", "jeff"], desired), ["old", "jeff"]);
});

// A dual brick is probed once per node it occupies, and every probe hits the
// head's endpoint. Counting each hit as its own instance made getState() report
// the brick twice on every node (200 GB used of a 121 GB cap for the 0731 TP=2
// stack), so the board showed the cluster over budget instead of "loaded".
test("a serving dual brick is detected once and counted once per node", async () => {
  const dual = {
    id: "dual", placement: "dual", nodes: ["spark1", "spark2"], ramGB: 80, port: 8000,
    servedModel: "dual",
    launch: { spark1: { target: "local", ready: { host: "127.0.0.1", port: 8000, servedModel: "dual" } } },
  };
  const base = makeCatalog();
  const mgr = Object.create(ComposerManager.prototype);
  Object.assign(mgr, {
    catalog: {
      ...base,
      models: [dual],
      getModel: (id) => (id === "dual" ? dual : base.getModel(id)),
      toPublic: () => ({ nodeCapacityGB: { spark1: 128, spark2: 128 } }),
    },
    _running: [], _applying: false, _disposed: false, _log: [], onChange: null,
    _loadPresets: () => [],
    _probeReady: async () => true,
    _gatewayStarting: async () => [],
  });
  await mgr._detect();
  assert.equal(mgr._running.length, 1);
  const { perNode } = mgr.getState();
  for (const node of ["spark1", "spark2"]) {
    assert.deepEqual(perNode[node].running.map((r) => r.id), ["dual"], node);
  }
});

// A dual brick holds its weightGB on BOTH nodes, and memcheck is what drops the
// page cache CUDA counts as used. Guarding only the head let a cache-full worker
// fail GLM's InstantTensor load (its buffer is sized from the MIN free memory
// across ranks), so the generated start must guard the peer node too.
test("a dual brick's start guards memory on both nodes", () => {
  const cat = new ModelCatalog();
  const dual = cat.models.find((m) => m.placement === "dual" && m.gateway !== false && m.weightGB > 0);
  if (!dual) return; // no dual brick in the catalog right now
  const yaml = generateLlamaSwapConfig(cat, { spark1: [dual.id], spark2: [dual.id] });
  const served = dual.launch[Object.keys(dual.launch)[0]].ready.servedModel || dual.servedModel;
  const cmd = yaml.split("\n").find((l, i, a) => a[i - 1]?.includes(`"${served}":`));
  const n = Math.round(dual.weightGB);
  assert.match(cmd, new RegExp(`\\{ /\\S+/memcheck\\.sh ${n} \\|\\| exit 1; \\$\\{ssh2\\} "/\\S+/memcheck\\.sh ${n}" \\|\\| exit 1;`));
});

// Auto-repair: a TP worker left running after its head is gone serves nothing
// but keeps its whole memory share, so every later start fails (a GLM worker
// held 103 GiB on spark2 for 3 days). The reaper must remove it — and must
// never touch a pair that is merely starting or a node it could not inspect.
function reaperMgr() {
  const glm = {
    id: "glm", placement: "dual", nodes: ["spark1", "spark2"], container: "glm-head",
    peerContainers: { spark2: ["glm-worker"] },
    launch: { spark1: { target: "local" } },
  };
  const removed = [];
  const mgr = Object.create(ComposerManager.prototype);
  Object.assign(mgr, {
    _orphanSince: new Map(), _log: [], _disposed: false, onChange: null,
    _removeContainer: async (node, name) => (removed.push(`${name}@${node}`), true),
  });
  const ps = (names, answered = true) => Object.assign(new Set(names), answered ? { answered } : {});
  return { mgr, removed, bricks: [{ model: glm }], ps };
}

test("an orphaned dual worker is removed once it outlives the grace period", async () => {
  const { mgr, removed, bricks, ps } = reaperMgr();
  const cont = { spark1: ps([]), spark2: ps(["glm-worker"]) };
  await mgr._reapOrphans(bricks, cont, 0);
  await mgr._reapOrphans(bricks, cont, 60_000);
  assert.deepEqual(removed, [], "a worker that just started (head coming up) must survive");
  await mgr._reapOrphans(bricks, cont, 181_000);
  assert.deepEqual(removed, ["glm-worker@spark2"]);
});

test("a worker whose head is up, or whose head node could not be inspected, is never reaped", async () => {
  const { mgr, removed, bricks, ps } = reaperMgr();
  for (const t of [0, 400_000]) {
    await mgr._reapOrphans(bricks, { spark1: ps(["glm-head"]), spark2: ps(["glm-worker"]) }, t);
  }
  for (const t of [500_000, 900_000]) {
    // docker ps failed on the head node: unknown is not "gone"
    await mgr._reapOrphans(bricks, { spark1: ps([], false), spark2: ps(["glm-worker"]) }, t);
  }
  assert.deepEqual(removed, []);
});

test("the orphan clock resets when the head comes back", async () => {
  const { mgr, removed, bricks, ps } = reaperMgr();
  await mgr._reapOrphans(bricks, { spark1: ps([]), spark2: ps(["glm-worker"]) }, 0);
  await mgr._reapOrphans(bricks, { spark1: ps(["glm-head"]), spark2: ps(["glm-worker"]) }, 100_000);
  await mgr._reapOrphans(bricks, { spark1: ps([]), spark2: ps(["glm-worker"]) }, 200_000);
  assert.deepEqual(removed, [], "the 3-minute window restarts after the head reappeared");
});

// An apply blocks in the gateway load for the whole cold start; detection used
// to be skipped while applying, so the board showed nothing exactly while the
// user was watching a model load. It must keep reporting the loading brick.
test("detection keeps reporting a loading brick while an apply is in flight", async () => {
  const glm = {
    id: "glm", placement: "dual", nodes: ["spark1", "spark2"], container: "glm-head", servedModel: "glm",
    launch: { spark1: { target: "local", ready: { host: "127.0.0.1", port: 8888, servedModel: "glm" } } },
  };
  const mgr = Object.create(ComposerManager.prototype);
  Object.assign(mgr, {
    catalog: { models: [glm], getModel: (id) => (id === "glm" ? glm : null) },
    _running: [], _applying: true, _disposed: false, _log: [], onChange: null,
    stats: Object.assign(Object.create(ModelStats.prototype), { file: "/dev/null", models: { glm: { loads: [240] } }, _save() {} }),
    _loadStart: new Map(),
    _probeReady: async () => false,
    _gatewayStarting: async () => [],
    _nodeContainers: async () => Object.assign(new Set(["glm-head"]), { answered: true }),
    _containerLoadInfo: async () => ({ startedAtMs: Date.now() - 60_000, lines: ["Loading safetensors: 40% Completed"] }),
  });
  await mgr._detect();
  assert.equal(mgr._running.length, 1);
  const r = mgr._running[0];
  assert.equal(r.state, "loading");
  assert.equal(r.progress.phase, "loading weights");
  assert.ok(r.progress.etaSec > 150 && r.progress.etaSec <= 180, `eta ${r.progress.etaSec}`);
});

// Every model — not only container ones — must learn its load time on its first
// load and persist it, so the NEXT load has an ETA even after a restart/reboot.
function timingMgr({ model, ready, starting = [], containers = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "composer-load-"));
  const mgr = Object.create(ComposerManager.prototype);
  Object.assign(mgr, {
    catalog: { models: [model], getModel: (id) => (id === model.id ? model : null) },
    _running: [], _applying: false, _disposed: false, _log: [], onChange: null,
    stats: new ModelStats(path.join(dir, "model-stats.json")),
    _loadStart: new Map(),
    _probeReady: async () => ready.value,
    _gatewayStarting: async () => starting,
    _nodeContainers: async () => Object.assign(new Set(containers), { answered: true }),
  });
  return { mgr, file: path.join(dir, "model-stats.json") };
}

test("a gateway-started model without a container is shown loading and its first load is persisted", async (t) => {
  const ds4 = {
    id: "ds4", placement: "single", nodes: ["spark1", "spark2"], servedModel: "ds4",
    launch: {
      spark1: { target: "local", ready: { host: "127.0.0.1", port: 8000, servedModel: "ds4" } },
      spark2: { target: "ssh", host: "Spark2", ready: { host: "10.100.72.1", port: 8000, servedModel: "ds4" } },
    },
  };
  const ready = { value: false };
  const starting = [{ model: "ds4", proxy: "http://10.100.72.1:8000" }];
  const { mgr, file } = timingMgr({ model: ds4, ready, starting });
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  await mgr._detect();
  assert.equal(mgr._running[0].state, "loading");
  assert.equal(mgr._running[0].node, "spark2", "placed on the node the gateway proxies to");
  assert.equal(mgr._running[0].progress.etaSec, null, "no ETA before the first measured load");

  starting.length = 0;
  ready.value = true;
  t.mock.timers.tick(95_000);
  await mgr._detect();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")).models.ds4.loads, [95]);

  // A fresh manager (dashboard restart) reads it back and gives the next load an ETA.
  const again = timingMgr({ model: ds4, ready: { value: false }, starting: [{ model: "ds4", proxy: "http://127.0.0.1:8000" }] });
  again.mgr.stats = new ModelStats(file);
  await again.mgr._detect();
  t.mock.timers.tick(30_000);
  await again.mgr._detect();
  assert.equal(again.mgr._running[0].progress.etaSec, 65);
});

test("a serving model whose probe blips is not recorded as a days-long load", async (t) => {
  const glm = {
    id: "glm", placement: "dual", nodes: ["spark1", "spark2"], container: "glm-head", servedModel: "glm",
    launch: { spark1: { target: "local", ready: { host: "127.0.0.1", port: 8888, servedModel: "glm" } } },
  };
  const ready = { value: true };
  const { mgr, file } = timingMgr({ model: glm, ready, containers: ["glm-head"] });
  t.mock.timers.enable({ apis: ["Date"], now: 10 * 86_400_000 });
  mgr._containerLoadInfo = async () => ({ startedAtMs: 7 * 86_400_000, lines: [] }); // started 3 days ago
  await mgr._detect(); // serving
  ready.value = false;
  t.mock.timers.tick(5_000);
  await mgr._detect(); // one missed probe: looks "loading"
  ready.value = true;
  t.mock.timers.tick(5_000);
  await mgr._detect(); // back
  assert.deepEqual(mgr.stats.loads("glm"), []);
});

// llama-swap refused the whole config over `in: [text, image, video]`
// ("invalid modality"), kept its old file, and the new Qwen3.8 models were
// never loadable through the gateway.
test("the gateway config only advertises modalities llama-swap accepts", () => {
  const brick = {
    id: "q", displayName: "Q", placement: "single", nodes: ["spark1"], weightGB: 10, port: 8007, servedModel: "Q",
    inputs: ["text", "image", "video"], outputs: ["text"],
    launch: { spark1: { target: "local", start: { cmd: "/x/start.sh" }, stop: { cmd: "/x/stop.sh" }, ready: { host: "127.0.0.1", port: 8007, servedModel: "Q" } } },
  };
  const catalog = { models: [brick], nodeBudgetGB: () => 113, nodeCapacityGB: () => 121, getModel: () => brick };
  const yaml = generateLlamaSwapConfig(catalog, { spark1: ["q"] });
  assert.match(yaml, /in: \[text, image\]/);
  assert.doesNotMatch(yaml, /video/);
});

// llama-swap runs with -watch-config: ANY write to its config makes it reload,
// and a reload stops every running model through its cmdStop — the recipe's
// stop.sh. Re-applying an unchanged assignment rewrote the identical file and
// killed GLM mid-benchmark (2026-12-11). An unchanged config must not be touched.
test("an unchanged llama-swap config is not rewritten (a rewrite reloads and stops every model)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsw-"));
  const p = path.join(dir, "config.yaml");
  assert.equal(writeConfigIfChanged(p, "a: 1\n"), true);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(p, old, old);
  assert.equal(writeConfigIfChanged(p, "a: 1\n"), false);
  assert.equal(fs.statSync(p).mtimeMs, old.getTime(), "file must not be touched");
  assert.equal(writeConfigIfChanged(p, "a: 2\n"), true);
  assert.equal(fs.readFileSync(p, "utf8"), "a: 2\n");
});

// llama-swap stops EVERY running model when it reloads its config, through each
// model's cmdStop. Adding a model to spark2 changed the file, so the reload ran
// GLM's stop.sh on spark1 although the composer kept it (2026-12-11). An
// assigned model's lifecycle is the composer's (it stops what leaves the
// assignment itself), so its cmdStop must not stop the recipe: llama-swap only
// drops its keeper, and the idempotent cmd re-adopts the running server.
// Unassigned on-demand models keep the real stop so swapping still works.
test("a config reload never stops an assigned model on any node", () => {
  const mk = (id, node, port) => ({
    id, placement: "single", nodes: [node], servedModel: id, port, weightGB: 40,
    launch: {
      [node]: { target: "local", start: { cmd: `/x/${id}/start.sh` }, stop: { cmd: `/x/${id}/stop.sh` },
        ready: { host: "127.0.0.1", port, servedModel: id } },
    },
  });
  const cat = {
    models: [mk("a1", "spark1", 8889), mk("b2", "spark2", 8010), mk("idle", "spark1", 8000)],
    getModel: (id) => cat.models.find((m) => m.id === id) || null,
    nodeBudgetGB: () => 113,
    nodeCapacityGB: () => 121,
    reserveGB: () => 8,
  };
  const entry = (y, name) => y.slice(y.indexOf(`  "${name}":`)).split(/\n(?= {2}"|\S)/)[0];
  const y = generateLlamaSwapConfig(cat, { spark1: ["a1"], spark2: ["b2"] });
  assert.doesNotMatch(entry(y, "a1"), /stop\.sh/, "assigned spark1 model: reload must not run stop.sh");
  assert.doesNotMatch(entry(y, "b2"), /stop\.sh/, "assigned spark2 model: reload must not run stop.sh");
  assert.match(entry(y, "a1"), /start\.sh/, "still started through the gateway");
  assert.match(entry(y, "idle"), /cmdStop: bash -c '\/x\/idle\/stop\.sh'/, "on-demand model keeps its real stop");
});
