-- =============================================================================
-- TEACHER DIARY: SECURITY FIXES FOR A PROJECT SHARED WITH LEDGER AND LEVELUP
-- File: security_fix_role_and_notifications.sql
-- =============================================================================
--
-- What this fixes:
--   1. A teacher could change their own public.users.role (for example to
--      'principal'), because the "Users can update own profile" / "Users can
--      insert own profile" policies do not restrict the column. Now only an
--      admin can set or change a role. Everyone can still update their own
--      name, email and avatar as before.
--   2. Any signed-in user could insert a notification for any recipient
--      ("Authenticated users can send notifications"). Now only active Teacher
--      Diary users (public.has_diary_access()) can insert notifications, and
--      notify_principals() checks the same thing (same body as Ledger SQL 11).
--
-- Who counts as an admin (may set or change a role):
--   * an active app_access row for this school with app_role admin/super_admin
--     in the Diary (diary/teacher/teacher_diary) or in Ledger, or
--   * public.users.role admin/super_admin (a teacher can no longer give
--     themselves this, because of fix 1).
--   Changes made from the SQL editor, migrations or service-role jobs are not
--   checked: the guard only applies to requests from the website
--   (Supabase request role 'authenticated' or 'anon').
--
-- Safe to run more than once. It drops no table, column or data.
-- It is meant for a project shared with Ledger, so it needs public.app_access
-- and public.ledger_school_id() (Ledger) plus public.users and
-- public.notifications (Teacher Diary). It stops with an error and changes
-- nothing if one is missing.
--
-- DO NOT run all_migrations.sql on a shared project: its last step drops
-- public.schools with CASCADE (Ledger depends on it) and it drops school_id
-- columns.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Prerequisites (fail closed)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'DIARY_FIX_PREREQ: public.users is missing. Nothing was changed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'role') THEN
    RAISE EXCEPTION 'DIARY_FIX_PREREQ: public.users.role is missing. Nothing was changed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'school_id') THEN
    RAISE EXCEPTION 'DIARY_FIX_PREREQ: public.users.school_id is missing (was all_migrations.sql run here?). Nothing was changed.';
  END IF;
  IF to_regclass('public.app_access') IS NULL THEN
    RAISE EXCEPTION 'DIARY_FIX_PREREQ: public.app_access (Ledger) is missing. Nothing was changed.';
  END IF;
  IF to_regprocedure('public.ledger_school_id()') IS NULL THEN
    RAISE EXCEPTION 'DIARY_FIX_PREREQ: public.ledger_school_id() (Ledger) is missing. Nothing was changed.';
  END IF;
  IF to_regclass('public.notifications') IS NULL THEN
    RAISE EXCEPTION 'DIARY_FIX_PREREQ: public.notifications (Teacher Diary) is missing. Nothing was changed.';
  END IF;
END $$;

-- has_diary_access(): created only if Ledger SQL 10 has not created it yet.
-- Same definition as Ledger SQL 10, so an existing copy is left alone.
DO $$
BEGIN
  IF to_regprocedure('public.has_diary_access()') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.has_diary_access()
      RETURNS boolean
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = public, pg_temp
      AS $body$
        SELECT (
          auth.uid() IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.app_access a
            WHERE a.user_id = auth.uid()
              AND a.app_name IN ('diary', 'teacher', 'teacher_diary')
              AND a.is_active = true
              AND a.school_id = public.ledger_school_id()
          )
        );
      $body$
    $fn$;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.has_diary_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_diary_access() TO authenticated;

-- ---------------------------------------------------------------------------
-- 1. Only admins can set or change public.users.role
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.diary_can_manage_user_roles()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT (
    auth.uid() IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.app_access a
        WHERE a.user_id = auth.uid()
          AND a.app_name IN ('diary', 'teacher', 'teacher_diary', 'ledger')
          AND a.app_role IN ('admin', 'super_admin')
          AND a.is_active = true
          AND a.school_id = public.ledger_school_id()
      )
      OR EXISTS (
        SELECT 1
        FROM public.users u
        WHERE u.id = auth.uid()
          AND u.role IN ('admin', 'super_admin')
      )
    )
  );
$$;

REVOKE ALL ON FUNCTION public.diary_can_manage_user_roles() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.diary_can_manage_user_roles() TO authenticated;

CREATE OR REPLACE FUNCTION public.diary_guard_user_role()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Only requests from the website are checked (see the header).
  IF COALESCE(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- A new profile row gets the column default ('teacher'). Only an admin may
    -- insert a row with another role.
    IF NEW.role IS NOT NULL AND NEW.role <> 'teacher'
       AND NOT public.diary_can_manage_user_roles() THEN
      RAISE EXCEPTION 'DIARY_ROLE_CHANGE_DENIED: only an admin can set a role.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.role IS DISTINCT FROM OLD.role
        AND NOT public.diary_can_manage_user_roles() THEN
    RAISE EXCEPTION 'DIARY_ROLE_CHANGE_DENIED: only an admin can change a role.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.diary_guard_user_role() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_diary_guard_user_role ON public.users;
CREATE TRIGGER trg_diary_guard_user_role
  BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.diary_guard_user_role();

-- ---------------------------------------------------------------------------
-- 2. Only active Diary users can insert notifications
-- ---------------------------------------------------------------------------
-- Drop every INSERT policy on notifications (the old one is
-- "Authenticated users can send notifications"), then add one that checks
-- has_diary_access(). SELECT and UPDATE policies are not touched.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT policyname, cmd
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'notifications'
  LOOP
    IF p.cmd = 'INSERT' THEN
      EXECUTE format('DROP POLICY %I ON public.notifications', p.policyname);
    ELSIF p.cmd = 'ALL' THEN
      -- An ALL policy also allows inserts. It is not dropped automatically
      -- because it may also be the only read policy; review it by hand.
      RAISE WARNING 'notifications has an ALL policy (%) that also allows inserts. Review it.', p.policyname;
    END IF;
  END LOOP;
END $$;

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

CREATE POLICY diary_notifications_insert
ON public.notifications
FOR INSERT TO authenticated
WITH CHECK (public.has_diary_access());

-- notify_principals() is SECURITY DEFINER, so it skips RLS. Same body as
-- Ledger SQL 11: it refuses callers without Diary access.
CREATE OR REPLACE FUNCTION public.notify_principals(
  p_type text,
  p_title text,
  p_message text,
  p_related_date date,
  p_related_entry_ids text[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'DIARY_AUTH_REQUIRED: authenticated user required.';
  END IF;

  IF NOT public.has_diary_access() THEN
    RAISE EXCEPTION 'DIARY_ACCESS_DENIED: active Diary access required.';
  END IF;

  INSERT INTO public.notifications (user_id, type, title, message, related_date, related_entry_ids)
  SELECT DISTINCT recipient_id, p_type, p_title, p_message, p_related_date, p_related_entry_ids
  FROM (
    SELECT a.user_id AS recipient_id
    FROM public.app_access a
    WHERE a.school_id = public.ledger_school_id()
      AND a.app_name IN ('diary', 'teacher', 'teacher_diary')
      AND a.app_role IN ('principal', 'admin', 'super_admin')
      AND a.is_active = true
    UNION
    SELECT u.id AS recipient_id
    FROM public.users u
    WHERE u.school_id = public.ledger_school_id()
      AND u.role IN ('principal', 'admin', 'super_admin')
  ) recipients;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_principals(text, text, text, date, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.notify_principals(text, text, text, date, text[]) TO authenticated;

COMMIT;

-- ---------------------------------------------------------------------------
-- Check after running (expected: one trigger row, one INSERT policy row)
-- ---------------------------------------------------------------------------
-- SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_diary_guard_user_role';
-- SELECT policyname, cmd, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'notifications';
