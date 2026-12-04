# Running jobs as the submitting user

A job sent through `POST /external/jobs` is submitted, and cancelled, as the
server account whose name is exactly the sender's MFF user name. MFF's backend
gets there only through `sudo` and one program, `slurm-launch`. Until the steps
below are done, no job can be submitted from MFF.

## What the launcher does

It runs as the user (it has no root rights), takes no arguments, reads one
request on standard input, and only ever runs `sbatch` on the job folder's
`submit.sh` or `scancel` on one job number. It refuses:

- root, system accounts (uid under 1000) and Slurm's own service accounts;
- accounts in a group that gives root or as good as root;
- any account whose owner has not opted in.

Each user opts in once: the SLURM module's **My account** tab (and the refusal a
submitting module shows) gives a command that writes a code into
`~/.mff-slurm/allow`, which only that account can write. Removing the file
switches it off.

## Install (as root)

Check first: the server has `python3` and `setfacl`; the file system holding
MFF's user workspaces supports POSIX ACLs; compute nodes see the same files and
accounts; every parent folder of the workspaces can be entered by the users
(`namei -l`); the backend's service does not set `NoNewPrivileges`.

Run in the module folder. Module checkouts can be changed by the backend
account, so compare the checksum of the installed copy with the one given for
this version.

    sudo install -d -o root -g root -m 0755 /usr/local/libexec/mff-slurm
    sudo install -o root -g root -m 0755 launcher/slurm-launch /usr/local/libexec/mff-slurm/slurm-launch
    sha256sum /usr/local/libexec/mff-slurm/slurm-launch

Then the sudo rule. Fill in the two placeholders of `sudoers.example` (the
backend's account, and a group holding the accounts that may run MFF jobs):

    sed -e 's/^mff-service-account /ACCOUNT /' -e 's/(%mff-slurm-users)/(%GROUP)/' launcher/sudoers.example > /tmp/mff-slurm.sudoers
    sudo visudo -cf /tmp/mff-slurm.sudoers
    sudo install -o root -g root -m 0440 /tmp/mff-slurm.sudoers /etc/sudoers.d/mff-slurm
    sudo visudo -c

Then press Update for the module in MFF (it adds the new database column and
table).

The backend account can run the launcher as anyone in that group who has opted
in, so keep the group as small as is practical.

## Optional settings

`/etc/mff-slurm/launch.json`, root-owned and writable by root only:

    {
      "sbatch": "/usr/bin/sbatch",
      "scancel": "/usr/bin/scancel",
      "refusedAccounts": [],
      "refusedGroups": [],
      "allowAdminAccounts": []
    }

Every key may be left out. `refusedAccounts` and `refusedGroups` add to the
built-in lists. `allowAdminAccounts` names administrator accounts that may run
jobs all the same (empty unless root decides otherwise; root and system accounts
are refused whatever it says).

## After an update

If the module says to install the new copy, repeat the two `install` and
`sha256sum` lines for the launcher.
