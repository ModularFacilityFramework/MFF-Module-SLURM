const test = require('node:test');
const assert = require('node:assert');
const P = require('../backend/services/slurmConfigParser');

const BASE = `# test cluster
ClusterName=testc
SlurmctldHost=ctl
GresTypes=gpu
SelectType=select/cons_tres
MaxJobCount=10000
NodeName=n[1-2] CPUs=8 Gres=gpu:a100:2 State=UNKNOWN
NodeName=n3 CPUs=4
PartitionName=cpu Nodes=n[1-3] Default=YES MaxTime=INFINITE State=UP
PartitionName=gpu Nodes=n[1-2] Default=NO MaxTime=INFINITE State=UP
`;

test('hostlist expansion: ranges, zero padding, lists, suffixes, errors', () => {
  assert.deepStrictEqual(P.expandHostlist('n[1-3],extra4'), ['n1', 'n2', 'n3', 'extra4']);
  assert.deepStrictEqual(P.expandHostlist('gpu[08-10]x'), ['gpu08x', 'gpu09x', 'gpu10x']);
  assert.deepStrictEqual(P.expandHostlist('a[1,3-4]'), ['a1', 'a3', 'a4']);
  for (const bad of ['a[1-', 'a[3-1]', 'a[x]', ',a', 'a,,b', 'a[1-99999999]']) assert.throws(() => P.expandHostlist(bad), bad);
});

test('parsing: comments, continuations, quoted values, include', () => {
  const { entries, errors } = P.parse('A=1 # c\nB="x # y" C=3\nNodeName=n1 \\\n  CPUs=4\nInclude other.conf\n\n');
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(entries.map(e => e.pairs.map(p => `${p.key}=${p.value}`)), [
    ['A=1'], ['B=x # y', 'C=3'], ['NodeName=n1', 'CPUs=4'], ['Include=other.conf']
  ]);
  assert.match(P.parse('this is not a setting').errors[0], /cannot parse/);
});

test('a good slurm.conf validates; each semantic mistake is reported', () => {
  assert.deepStrictEqual(P.validateSlurmConf(BASE).errors, []);
  const errs = text => P.validateSlurmConf(text).errors.join(' | ');
  assert.match(errs(BASE.replace('Nodes=n[1-2]', 'Nodes=n[1-2],ghost')), /lists node 'ghost'/);
  assert.match(errs(BASE + 'NodeName=n3 CPUs=1\n'), /node 'n3' is defined more than once/);
  assert.match(errs(BASE.replace('GresTypes=gpu\n', '')), /uses Gres 'gpu' but GresTypes does not list it/);
  assert.match(errs(BASE.replace('Default=NO', 'Default=YES')), /more than one partition has Default=YES/);
  assert.match(errs(BASE.replace('SlurmctldHost=ctl\n', '')), /SlurmctldHost is not set/);
  assert.match(errs(BASE.replace('Nodes=n[1-2]', 'Nodes=n[1-')), /unbalanced/);
  assert.match(errs(BASE + 'PartitionName=cpu Nodes=n1\n'), /defined more than once/);
  assert.match(errs(BASE + 'PartitionName=empty\n'), /has no Nodes=/);
});

test('size and control-character limits', () => {
  assert.match(P.validateFile('slurm.conf', 'A=1\n' + 'x'.repeat(P.MAX_BYTES)).errors[0], /larger than/);
  assert.match(P.validateFile('slurm.conf', 'A=1\u0000\n').errors[0], /control characters/);
});

test('gres.conf rules', () => {
  const ok = 'Name=gpu Type=a100 File=/dev/nvidia[0-1] Count=1\nNodeName=n[1-2] Name=gpu File=/dev/nvidia0\nAutoDetect=nvml\n';
  assert.deepStrictEqual(P.validateGresConf(ok).errors, []);
  const errs = t => P.validateGresConf(t).errors.join(' | ');
  assert.match(errs('Type=a100 File=/dev/x'), /missing Name/);
  assert.match(errs('Name=gpu File=/etc/passwd'), /must be a \/dev\/ path/);
  assert.match(errs('Name=gpu Bogus=1'), /unknown gres.conf key 'Bogus'/);
  assert.match(errs('Name=gpu Count=lots'), /Count must be a number/);
});

test('programs that run as root cannot be changed from the app', () => {
  assert.deepStrictEqual(P.checkProgramKeys(BASE, BASE + 'MaxJobCount=5\n'), []);
  for (const line of ['Prolog=/tmp/x.sh', 'HealthCheckProgram=/tmp/h', 'ResumeProgram=/x', 'MailProg=/bin/sh', 'JobSubmitPlugins=lua', 'Include /tmp/evil.conf']) {
    const e = P.checkProgramKeys(BASE, `${BASE}${line}\n`);
    assert.strictEqual(e.length, 1, line);
    assert.match(e[0], /runs a program or plugin as root/);
  }
  // unchanged existing value is fine, changing or removing it is not
  const withProlog = `${BASE}Prolog=/etc/slurm/prolog.sh\n`;
  assert.deepStrictEqual(P.checkProgramKeys(withProlog, withProlog.replace('MaxJobCount=10000', 'MaxJobCount=1')), []);
  assert.strictEqual(P.checkProgramKeys(withProlog, BASE).length, 1);
  assert.strictEqual(P.checkProgramKeys(withProlog, withProlog.replace('prolog.sh', 'other.sh')).length, 1);
});

test('classification: comments none, partition/scalar reconfigure, nodes/GRES/plugins restart', () => {
  const c = (a, b, f = 'slurm.conf') => P.classifyChange(f, a, b);
  assert.strictEqual(c(BASE, BASE + '# a comment\n').action, 'none');
  assert.strictEqual(c(BASE, BASE.replace('MaxTime=INFINITE State=UP\nPartitionName=gpu', 'MaxTime=60 State=UP\nPartitionName=gpu')).action, 'reconfigure');
  assert.strictEqual(c(BASE, BASE.replace('MaxJobCount=10000', 'MaxJobCount=20000')).action, 'reconfigure');
  assert.strictEqual(c(BASE, BASE.replace('CPUs=4', 'CPUs=8')).action, 'restart');
  assert.strictEqual(c(BASE, BASE + 'NodeName=n4 CPUs=2\n').action, 'restart');
  assert.strictEqual(c(BASE, BASE.replace('GresTypes=gpu', 'GresTypes=gpu,aicard')).action, 'restart');
  assert.strictEqual(c(BASE, BASE.replace('cons_tres', 'linear')).action, 'restart');
  assert.strictEqual(c('Name=gpu File=/dev/nvidia0\n', 'Name=gpu File=/dev/nvidia0\n# c\n', 'gres.conf').action, 'none');
  assert.strictEqual(c('Name=gpu File=/dev/nvidia0\n', 'Name=gpu File=/dev/nvidia[0-1]\n', 'gres.conf').action, 'restart');
  assert.match(c(BASE, BASE.replace('CPUs=4', 'CPUs=8')).reasons[0], /node definition changed: n3/);
});

test('diff: hunks with context, counts, unchanged', () => {
  assert.strictEqual(P.diffLines(BASE, BASE).changed, false);
  const d = P.diffLines(BASE, BASE.replace('MaxJobCount=10000', 'MaxJobCount=20000'));
  assert.strictEqual(d.changed, true);
  assert.deepStrictEqual([d.added, d.removed, d.hunks.length], [1, 1, 1]);
  const lines = d.hunks[0].lines.map(l => `${l.t}${l.text}`);
  assert.ok(lines.includes('-MaxJobCount=10000') && lines.includes('+MaxJobCount=20000'));
  assert.ok(lines.length <= 8, 'context is trimmed to 3 lines each side');
  // new file
  assert.strictEqual(P.diffLines('', 'A=1\n').added, 1);
});

test('normalisation: CRLF and missing final newline', () => {
  assert.strictEqual(P.normaliseText('A=1\r\nB=2'), 'A=1\nB=2\n');
});
