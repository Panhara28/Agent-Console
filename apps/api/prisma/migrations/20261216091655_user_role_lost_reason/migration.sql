-- AlterTable
ALTER TABLE `Job` MODIFY `failureReason` ENUM('source_error', 'sandbox_error', 'agent_error', 'invalid_output', 'turn_limit', 'cost_limit', 'time_limit', 'lease_expired', 'not_started', 'repository_disabled', 'user_disabled', 'user_role_lost') NULL;
