'use strict';

importScripts('engine.js');

const modules = Object.create(null);
let game;
const side = /^(recommend|simulate)_(raid|candy|tower|underground|bloc)$/;
function calculate(request) {
  if (request?.mode === 'recommend') return modules.teambuilder.recommendFromRequest(game, request);
  if (request?.mode === 'simulate') return modules.battle_sim.simulateFromRequest(game, request);
  if (side.test(request?.mode)) return modules.side_modes.dispatchSideModeRequest(game, request);
  throw new Error('不支持的计算类型');
}

try {
  PKC_SHARED_INIT(modules);
  game = modules.data_loader.loadGameData(TABLES);
  // Readiness requires a real battle with a synthetic team and a fixed seed.
  const probe = calculate({
    mode: 'simulate',
    team: [{id: 1, level: 20}],
    battles: [{kind: 'wild', enemies: [{id: 10, level: 5}]}],
    seed: 42, runs: 1, capture_replay: false, track_mon_stats: false
  });
  if (probe?.runs !== 1 || !Number.isFinite(probe.win_rate)) throw new Error();
  self.onmessage = ({data}) => {
    const {id, input} = data;
    try {
      const result = calculate(input);
      if (!result || result.error) throw new Error();
      self.postMessage({type: 'result', id, result});
    } catch {
      self.postMessage({type: 'error', id});
    }
  };
  self.postMessage({type: 'ready'});
} catch {
  self.postMessage({type: 'init-error'});
}
