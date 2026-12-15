DO $queue_handoff$
DECLARE
 source_job constant text := 'profile-queue-v7';
 target_job constant text := 'profile-queue-v8';
 source_state public.orgindex_profile_queue_state%ROWTYPE;
 target_state public.orgindex_profile_queue_state%ROWTYPE;
BEGIN
 IF NOT pg_try_advisory_xact_lock(728495) THEN RAISE EXCEPTION 'profile_worker_busy'; END IF;
 SELECT * INTO source_state FROM public.orgindex_profile_queue_state WHERE job=source_job FOR UPDATE;
 SELECT * INTO target_state FROM public.orgindex_profile_queue_state WHERE job=target_job FOR UPDATE;
 IF source_state.enabled IS FALSE AND target_state.enabled IS TRUE THEN RETURN; END IF;
 IF source_state.enabled IS DISTINCT FROM true THEN RAISE EXCEPTION 'source_not_active'; END IF;
 IF target_state.enabled IS TRUE OR COALESCE(target_state.last_step,0)>source_state.last_step THEN
  RAISE EXCEPTION 'target_active_or_ahead';
 END IF;
 UPDATE public.orgindex_profile_queue_state SET enabled=false WHERE job=source_job;
 INSERT INTO public.orgindex_profile_queue_state(job,cursor,last_step,enabled,next_due_at,updated_at,receipt)
 VALUES (target_job,source_state.cursor,source_state.last_step,true,
         least(source_state.next_due_at,clock_timestamp()),clock_timestamp(),
         coalesce(source_state.receipt,'{}'::jsonb) || jsonb_build_object('handoffFrom',source_job,'previousStep',source_state.last_step))
 ON CONFLICT (job) DO UPDATE SET cursor=EXCLUDED.cursor,last_step=EXCLUDED.last_step,enabled=true,
  next_due_at=EXCLUDED.next_due_at,updated_at=EXCLUDED.updated_at,receipt=EXCLUDED.receipt;
END
$queue_handoff$;
