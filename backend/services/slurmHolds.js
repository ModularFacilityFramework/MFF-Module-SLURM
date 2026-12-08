// A drain made for core or a module (the resource provider) says so in the
// node's own reason in Slurm: "mff(core,fleet): why". It lives with the node,
// so it survives restarts, and a drain somebody else makes or changes has
// another reason and is theirs.
const V = require('./slurmValidate');

const MARK = /^mff\(([a-z0-9_,-]+)\): (.*)$/;
const OWNER = /^[a-z][a-z0-9_-]{0,30}$/;

const holders = reason => {
  const m = MARK.exec(String(reason || ''));
  return m ? m[1].split(',').filter(Boolean) : [];
};

const why = reason => {
  const m = MARK.exec(String(reason || ''));
  return m ? m[2] : '';
};

function owner(value) {
  if (typeof value !== 'string' || !OWNER.test(value)) throw new V.ValidationError(`'${value}' is not an owner of a drain`);
  return value;
}

// within what a drain reason may hold (slurmValidate.reason)
function mark(owners, text) {
  const clean = String(text || '').replace(/[^A-Za-z0-9 _.,:;()/#@+-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `mff(${owners.join(',')}): ${clean || 'maintenance'}`.slice(0, 100).trim();
}

module.exports = { holders, why, owner, mark };
