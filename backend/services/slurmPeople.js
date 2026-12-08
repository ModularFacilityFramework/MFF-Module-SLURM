// How people are named and ordered in this module (user rule from core):
// a person is shown as "First Last (username)", and every list of people is
// sorted by first name, then last name, case-insensitively. A Slurm account
// with no MFF user has no first/last name: it is shown and sorted by its
// user name.
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function fullName(first, last) {
  return [first, last].map(s => String(s || '').trim()).filter(Boolean).join(' ');
}

function personLabel(username, first, last) {
  const name = fullName(first, last);
  return name ? `${name} (${username})` : String(username);
}

// {first, last, username} sort key: no first name -> the user name stands in.
function compareByName(a, b) {
  return collator.compare(a.first || a.username, b.first || b.username)
    || collator.compare(a.last || '', b.last || '')
    || collator.compare(a.username, b.username);
}

// username (any case) -> "First Last (username)", from coreApi.listUsers().
// With the user id a record was written under, only if that name is still
// theirs (names change and can be given again). Never throws: when core cannot
// list users the plain user name is used.
async function labeller(coreApi) {
  let byName = new Map();
  try {
    byName = new Map((await coreApi.listUsers()).map(u => [String(u.username).toLowerCase(), { id: u.id, label: personLabel(u.username, u.first_name, u.last_name) }]));
  } catch (err) { /* plain user names */ }
  return (username, userId) => {
    const found = byName.get(String(username).toLowerCase());
    const theirs = found && (userId === undefined || Number(found.id) === Number(userId));
    return theirs ? found.label : String(username);
  };
}

module.exports = { fullName, personLabel, compareByName, labeller };
