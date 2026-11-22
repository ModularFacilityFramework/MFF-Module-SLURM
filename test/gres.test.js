// gres.conf against the GPUs a node really has (backend/services/slurmGres.js).
const test = require('node:test');
const assert = require('node:assert');
const G = require('../backend/services/slurmGres');

const names = pairs => new Map(pairs);
const smi = names([[0, 'NVIDIA RTX A5000'], [1, 'NVIDIA GeForce RTX 3090'], [2, 'NVIDIA GeForce RTX 3090']]);

test('node specs and device lists expand', () => {
  assert.deepStrictEqual(G.expandHostlist('gpu[1-3,5]x,other'), ['gpu1x', 'gpu2x', 'gpu3x', 'gpu5x', 'other']);
  assert.ok(G.nodeMatches('GPUBOX[1-3]', 'gpubox2'));
  assert.ok(!G.nodeMatches('GPUBOX[1-3]', 'GPUBOX5'));
  assert.deepStrictEqual(G.expandDevices('/dev/nvidia[0-2]'), [0, 1, 2]);
  assert.deepStrictEqual(G.expandDevices('/dev/nvidia0,/dev/nvidia3'), [0, 3]);
});

test('names and counts', () => {
  assert.strictEqual(G.normaliseType('NVIDIA GeForce RTX 3090'), 'rtx_3090');
  assert.strictEqual(G.normaliseType('NVIDIA RTX A5000'), 'rtx_a5000');
  assert.ok(G.typeMatchesName('rtx_3090', 'NVIDIA GeForce RTX 3090'));
  assert.ok(G.typeMatchesName('nvidia_rtx_a5000', 'NVIDIA RTX A5000'));
  assert.ok(!G.typeMatchesName('rtx_3090', 'NVIDIA RTX A5000'));
  assert.deepStrictEqual(G.parseGresCounts('gpu:rtx_a5000:3,gpu:rtx_3090:4,aicard:1'), { rtx_a5000: 3, rtx_3090: 4 });
  assert.deepStrictEqual(G.parseGresCounts('gpu:7'), { '': 7 });
});

test('a file that matches the devices is fine; AutoDetect needs no check', () => {
  const text = 'NodeName=n1 Name=gpu Type=rtx_a5000 File=/dev/nvidia0\nNodeName=n1 Name=gpu Type=rtx_3090 File=/dev/nvidia[1-2]\n';
  assert.strictEqual(G.analyse({ text, node: 'n1', present: [0, 1, 2], names: smi, slurmGres: 'gpu:rtx_a5000:1,gpu:rtx_3090:2' }).status, 'ok');
  assert.strictEqual(G.analyse({ text: 'AutoDetect=nvidia\n', node: 'n1', present: [0, 1, 2], names: smi, slurmGres: 'gpu:3' }).status, 'ok');
});

test('a device that moved: the line follows it, only that line changes; a type that disagrees is only proposed', () => {
  const text = '# gpus\nNodeName=n1 Name=gpu Type=rtx_a5000 File=/dev/nvidia0\nNodeName=n1 Name=gpu Type=rtx_3090 File=/dev/nvidia1\nNodeName=n1 Name=gpu Type=rtx_3090 File=/dev/nvidia7\n';
  const a = G.analyse({ text, node: 'n1', present: [0, 1, 2], names: smi, slurmGres: 'gpu:rtx_a5000:1,gpu:rtx_3090:2' });
  assert.strictEqual(a.status, 'mismatch');
  assert.deepStrictEqual(a.missing, [7]);
  assert.strictEqual(a.proposal.how, 'replace');
  assert.strictEqual(a.autoApply, true);
  assert.strictEqual(a.proposal.content, text.replace('nvidia7', 'nvidia2'));
  const wrongType = G.analyse({ text: text.replace('Type=rtx_3090 File=/dev/nvidia7', 'Type=rtx_a5000 File=/dev/nvidia7'), node: 'n1', present: [0, 1, 2], names: smi, slurmGres: 'gpu:rtx_a5000:2,gpu:rtx_3090:1' });
  assert.strictEqual(wrongType.autoApply, false);
  assert.match(wrongType.notes.join(' '), /does not match the Type/);
  const noNames = G.analyse({ text, node: 'n1', present: [0, 1, 2], names: names([]), slurmGres: 'gpu:3' });
  assert.strictEqual(noNames.autoApply, false);
});

test('other nodes lines and a shared NodeName are never auto-changed', () => {
  const text = 'NodeName=n2 Name=gpu File=/dev/nvidia9\nNodeName=n[1-2] Name=gpu Type=rtx_3090 File=/dev/nvidia7\n';
  const a = G.analyse({ text, node: 'n1', present: [2], names: names([[2, 'NVIDIA GeForce RTX 3090']]), slurmGres: 'gpu:rtx_3090:1' });
  assert.strictEqual(a.status, 'mismatch');
  assert.strictEqual(a.autoApply, false);
  assert.ok(a.proposal.content.includes('NodeName=n2 Name=gpu File=/dev/nvidia9'), 'the other node line is left as is');
});

test('devices added or counts changed: rebuilt from nvidia-smi, auto only when slurm.conf agrees exactly', () => {
  const text = 'NodeName=n1 Name=gpu Type=rtx_3090 File=/dev/nvidia0\nNodeName=n1 Name=gpu Type=rtx_3090 File=/dev/nvidia5\n';
  const a = G.analyse({ text, node: 'n1', present: [0, 1, 2], names: smi, slurmGres: 'gpu:rtx_a5000:1,gpu:rtx_3090:2' });
  assert.strictEqual(a.proposal.how, 'regenerate');
  assert.match(a.proposal.content, /Type=rtx_a5000 File=\/dev\/nvidia0/);
  assert.match(a.proposal.content, /Type=rtx_3090 File=\/dev\/nvidia2/);
  assert.strictEqual(a.autoApply, true);
  const disagree = G.analyse({ text, node: 'n1', present: [0, 1, 2], names: smi, slurmGres: 'gpu:rtx_3090:3' });
  assert.strictEqual(disagree.autoApply, false);
  assert.match(disagree.notes.join(' '), /slurm\.conf/);
});

test('Gres= for the cards that exist, spelled like slurm.conf; the node line in slurm.conf is edited only when it is the node\'s own', () => {
  const nm = names([[0, 'NVIDIA RTX A5000'], [1, 'NVIDIA GeForce RTX 3090'], [2, 'NVIDIA RTX A5000'], [3, 'NVIDIA GeForce RTX 3090']]);
  assert.strictEqual(G.gresFromDevices([0, 1, 2, 3], nm, 'gpu:rtx_a5000:1,gpu:rtx_3090:2'), 'gpu:rtx_a5000:2,gpu:rtx_3090:2');
  assert.strictEqual(G.gresFromDevices([1], nm, ''), 'gpu:rtx_3090:1');
  const conf = 'GresTypes=gpu\nNodeName=n1 CPUs=8 Gres=gpu:rtx_a5000:1,gpu:rtx_3090:2 State=UNKNOWN\nNodeName=n2 CPUs=8 Gres=gpu:2\n';
  const e = G.replaceNodeGres(conf, 'N1', 'gpu:rtx_a5000:2,gpu:rtx_3090:2');
  assert.strictEqual(e.newLine, 'NodeName=n1 CPUs=8 Gres=gpu:rtx_a5000:2,gpu:rtx_3090:2 State=UNKNOWN');
  assert.strictEqual(e.content, conf.replace(e.oldLine, e.newLine));
  assert.strictEqual(G.replaceNodeGres('NodeName=n[1-2] CPUs=8 Gres=gpu:2\n', 'n1', 'gpu:1'), null, 'a shared pattern is not edited');
  assert.match(G.replaceNodeGres('NodeName=n3 CPUs=8\n', 'n3', 'gpu:1').newLine, /Gres=gpu:1$/);
});
