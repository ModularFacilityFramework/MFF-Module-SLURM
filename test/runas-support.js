// Stand-in for sudo, for tests: the module's real code runs "sudo", which runs
// the repository's real launcher as the account the tests run under. Only who
// the launcher believes it is (name, uid, groups, home) is replaced; its file,
// ownership and opt-in checks are real. No root, no real sudo, no real Slurm.
const fs = require('node:fs');
const path = require('node:path');
const config = require('../backend/config/slurmConfig');

const LAUNCHER = path.join(__dirname, '..', 'launcher', 'slurm-launch');
const CODE = 'a'.repeat(64);

const HARNESS = `
import importlib.machinery, importlib.util, json, os, sys
state, name = sys.argv[1], sys.argv[2]
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader('slurm_launch', ${JSON.stringify(LAUNCHER)})
launch = importlib.util.module_from_spec(importlib.util.spec_from_loader('slurm_launch', loader))
loader.exec_module(launch)
launch.CONFIG = os.path.join(state, 'launch.json')
launch.CONFIG_OWNER = os.getuid()
with open(os.path.join(state, 'accounts.json')) as handle:
    who = json.load(handle).get(name, {})
launch.account = lambda: (name, who.get('uid', 1000), os.path.join(state, 'home', name),
                          set(who.get('gids', [100])), who.get('groups', ['users']))
sys.argv = sys.argv[:1]
launch.main()
`;

function setupRunAs(dir, { sbatch, scancel } = {}) {
  const state = path.join(dir, 'runas');
  const bin = path.join(state, 'libexec');
  fs.mkdirSync(bin, { recursive: true });
  fs.chmodSync(state, 0o755);
  fs.chmodSync(bin, 0o755);
  const harness = path.join(state, 'harness.py');
  fs.writeFileSync(harness, HARNESS);
  const launcherPath = path.join(bin, 'slurm-launch'); // stands for the installed copy
  fs.writeFileSync(launcherPath, '', { mode: 0o755 });
  fs.chmodSync(launcherPath, 0o755);
  const calls = path.join(state, 'sudo.log');
  const sudoBin = path.join(state, 'sudo');
  fs.writeFileSync(sudoBin, `#!/bin/sh
echo "$*" >> "${calls}"
if [ "$#" != 5 ] || [ "$1" != -n ] || [ "$2" != -u ] || [ "$4" != -- ] || [ "$5" != "${launcherPath}" ] || [ -f "${state}/no-rule-$3" ]; then
  echo "sudo: a password is required" >&2; exit 1
fi
exec /usr/bin/python3 -I "${harness}" "${state}" "$3"
`, { mode: 0o755 });

  const accounts = {};
  const account = (name, who = {}) => {
    accounts[name] = who;
    fs.writeFileSync(path.join(state, 'accounts.json'), JSON.stringify(accounts));
    fs.mkdirSync(path.join(state, 'home', name), { recursive: true });
    fs.chmodSync(path.join(state, 'home', name), 0o755);
    return path.join(state, 'home', name);
  };
  // what the user's own command does
  const optIn = (name, code = CODE) => {
    const folder = path.join(state, 'home', name, '.mff-slurm');
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o700);
    fs.writeFileSync(path.join(folder, 'allow'), `${code}\n`);
    fs.chmodSync(path.join(folder, 'allow'), 0o600);
  };
  const configure = data => {
    fs.writeFileSync(path.join(state, 'launch.json'), JSON.stringify(data));
    fs.chmodSync(path.join(state, 'launch.json'), 0o644);
  };
  configure({ ...(sbatch ? { sbatch } : {}), ...(scancel ? { scancel } : {}) });
  account('alice');
  optIn('alice');
  Object.assign(config, { sudoBin, launcherPath, launcherOwner: process.getuid() });
  return {
    state, sudoBin, launcherPath, harness, account, optIn, configure,
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []),
    // alice (user 10) already has the code the tests put in her allow file
    seed: pool => pool.tables.slurm_account_link.set(10, { username: 'alice', code: CODE })
  };
}

module.exports = { setupRunAs, CODE, LAUNCHER };
