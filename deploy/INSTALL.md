# GPU limit check at submission: install (needs root, once)

What it does: a job that asks for more GPUs than its user or group may use at once is refused
when it is submitted, with a plain message ("Refused: this job asks for 4 GPUs, but group labA may
use at most 3 GPUs at once. Ask for 3 or fewer."). sbatch prints it and cryoSPARC shows it in the
job's event log. Nothing is refused when anything about the job or its user is unknown.

How: `job_submit.lua` (read by slurmctld) calls `gpu_refusal()` from `job_submit_gpu_check.lua`. The
rule reads the limits from `/etc/slurm/gpu_limits.lua`, which the MFF Slurm module writes (over SSH,
as it writes `slurm.conf` in the Config tab) when the backend starts, when a limit is changed in MFF,
and every ten minutes.

1. Let the module write the limits file. On the controller, one sudoers line for the user in
   `SLURM_SSH_USER` (default `slurm`), next to the one that exists for `slurm.conf`:

       slurm ALL=(root) NOPASSWD: /usr/bin/install -m 0644 /dev/stdin /etc/slurm/gpu_limits.lua

   (`visudo -c` to check it.)
2. Put the rule in `/etc/slurm/job_submit.lua`: paste the body of `job_submit_gpu_check.lua` (from
   `local GPU_LIMITS_FILE` on) before `function slurm_job_submit`, and make `slurm_job_submit` start with

       local refusal = gpu_refusal(job_desc)
       if refusal then slurm.log_user(refusal); return slurm.ERROR end

   Keep the rest of the file as it is. Check it first: `luac5.4 -p /etc/slurm/job_submit.lua`
   (slurmctld does not start with a damaged file). slurmctld reads the file again when it changes;
   no restart.
3. Update the module (Update all) and wait for the limits file: after a minute `/etc/slurm/gpu_limits.lua`
   exists on the controller (the backend log says `GPU limits file ... not written` if it cannot write it).
4. Try it: `sbatch --test-only --gres=gpu:99 --wrap=true` as a user with a GPU limit should print the
   refusal; `--gres=gpu:1` should not.

Way back: take the `gpu_refusal` lines out of `job_submit.lua`, or delete `/etc/slurm/gpu_limits.lua`
(no file = no refusals).
