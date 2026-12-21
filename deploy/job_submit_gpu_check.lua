-- GPU limit check for slurmctld's job_submit.lua (user's order, 21/12/2026).
--
-- A job that asks for more GPUs than its user or group may use at once is refused at
-- submission, with a plain message that sbatch prints and cryoSPARC shows in the job's
-- event log, instead of waiting for ever with "AssocGrpGRES".
--
-- The limits are not looked up here (Lua cannot ask sacctmgr): the MFF Slurm module writes
-- them to /etc/slurm/gpu_limits.lua whenever a limit changes. This part only reads that file.
-- Whatever is missing or wrong - no file, unknown user or account, a request it cannot read -
-- lets the job through. It never refuses by mistake.
--
-- Use: paste everything below into job_submit.lua (before slurm_job_submit), and at the top
-- of slurm_job_submit call it:
--     local refusal = gpu_refusal(job_desc)
--     if refusal then slurm.log_user(refusal); return slurm.ERROR end
-- Check the file before saving (luac5.4 -p /etc/slurm/job_submit.lua).

local GPU_LIMITS_FILE = "/etc/slurm/gpu_limits.lua"

-- The table the module writes, or nil. Read in an empty environment: the file can only hold data.
local function gpu_limits()
   local chunk = loadfile(GPU_LIMITS_FILE, "t", {})
   if not chunk then return nil end
   local ok, data = pcall(chunk)
   if ok and type(data) == "table" and type(data.users) == "table" then return data.users end
   return nil
end

-- "gres/gpu:4", "gres/gpu:a100:2", "gres:gpu:2", "gpu:1", "gres/gpu" (= 1), also in a
-- comma list with other gres. Returns the number of GPUs asked for, or nil when there is no
-- GPU in it or it cannot be read for certain. The AI card is not a GPU.
local function gpus_in(text)
   if type(text) ~= "string" then return nil end
   local total = nil
   for part in text:gmatch("[^,]+") do
      local rest = part:match("^gres[/:]gpu(.*)$") or part:match("^gpu(.*)$")
      if rest and (rest == "" or rest:sub(1, 1) == ":") then
         local last = rest:match(":([^:]*)$")
         local n
         if last == nil or last == "" then
            n = 1
         elseif last:match("^%d+$") then
            n = tonumber(last)
         elseif last:match("^[%a_][%w_%-]*$") then
            n = 1 -- only a model name
         else
            return nil
         end
         total = (total or 0) + n
      end
   end
   return total
end

-- A count Slurm has set (1 or more); unset fields are nil or a huge "no value" number.
local function set_count(v)
   if type(v) == "number" and v >= 1 and v < 1000000000 then return v end
   return nil
end

-- The fewest GPUs the job can need, or nil. Fewest, so that a doubtful case is not refused.
local function gpus_asked(job_desc)
   local nodes = set_count(job_desc.min_nodes) or 1
   local tasks = set_count(job_desc.num_tasks) or 1
   local best = nil
   local function take(n) if n and (best == nil or n > best) then best = n end end
   take(gpus_in(job_desc.tres_per_job))
   local per_node = gpus_in(job_desc.tres_per_node) or gpus_in(job_desc.gres)
   take(per_node and per_node * nodes)
   local per_socket = gpus_in(job_desc.tres_per_socket)
   take(per_socket and per_socket * nodes)
   local per_task = gpus_in(job_desc.tres_per_task)
   take(per_task and per_task * tasks)
   return best
end

local function who(limit)
   if limit.by == "account" then return "group " .. tostring(limit.from) .. " may use at most %d GPUs at once" end
   if limit.by == "maxPerJob" then return "one job may use at most %d GPUs" end
   return "you may use at most %d GPUs at once"
end

-- The message to refuse with, or nil to let the job through.
function gpu_refusal(job_desc)
   local ok, message = pcall(function()
      local users = gpu_limits()
      local entry = users and users[job_desc.user_id]
      if not entry then return nil end
      local account = job_desc.account
      if type(account) ~= "string" or account == "" then account = entry.default end
      local limit = entry.accounts and entry.accounts[account]
      if not limit or type(limit.limit) ~= "number" then return nil end
      local asked = gpus_asked(job_desc)
      if not asked or asked <= limit.limit then return nil end
      if limit.limit == 0 then
         return string.format("Refused: this job asks for %d GPUs, but %s may not use any GPU now.", asked,
                              limit.by == "account" and ("group " .. tostring(limit.from)) or "you")
      end
      return string.format("Refused: this job asks for %d GPUs, but " .. who(limit) .. ". Ask for %d or fewer.",
                           asked, limit.limit, limit.limit)
   end)
   if not ok then
      slurm.log_error("gpu limit check: %s (the job is taken as it was asked)", tostring(message))
      return nil
   end
   return message
end
