-- PRC-L120: a tenant's facility condition options are authoritative.
--
-- 106 added institution_infrastructure_condition_check, CHECK (condition IN
-- ('Good', 'Fair', 'Needs repair', 'Unknown')), and the API validated the same
-- closed enum, so a tenant could add condition options
-- (institution_condition_options, 027) but never use one outside the four.
-- Owner decision 2026-11-21: validate against the tenant's list, and keep the
-- four values only as the default for a tenant that has configured none.
--
-- Fix: a BEFORE INSERT OR UPDATE OF condition trigger enforces the same rule
-- as InfrastructureService.validateCondition:
--   tenant has condition options -> condition must be one of them;
--   tenant has none              -> condition must be one of the four defaults.
-- The trigger is created before the CHECK is dropped (one transaction), so no
-- write is ever unchecked. Existing rows already hold one of the four defaults
-- (106 remapped them and validated the CHECK); they are not touched.
--
-- An UPDATE that leaves condition unchanged is not re-checked. The pg store always
-- lists condition in its SET clause, so the trigger fires on every facility edit;
-- a rename must not fail because the tenant's list changed after the value was
-- stored (InfrastructureService validates condition only when it is supplied).
--
-- RLS: the lookup runs as the writing role under FORCE RLS on
-- institution_condition_options, so it sees the options of the tenant bound
-- in app.tenant_id (the runtime path binds the row's tenant). A write with no
-- tenant bound sees no options and gets the four defaults.
--
-- Rollback (forward migration; fails if a row holds a non-default value):
--   ALTER TABLE institution_infrastructure ADD CONSTRAINT institution_infrastructure_condition_check
--     CHECK (condition IN ('Good', 'Fair', 'Needs repair', 'Unknown'));
--   DROP TRIGGER IF EXISTS trg_institution_infrastructure_condition_guard ON institution_infrastructure;
--   DROP FUNCTION IF EXISTS institution_infrastructure_condition_guard();
CREATE OR REPLACE FUNCTION institution_infrastructure_condition_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.condition IS NOT DISTINCT FROM OLD.condition THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM institution_condition_options o WHERE o.tenant_id = NEW.tenant_id
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM institution_condition_options o
       WHERE o.tenant_id = NEW.tenant_id AND o.name = NEW.condition
    ) THEN
      RAISE EXCEPTION 'facility condition % is not one of the tenant''s condition options',
        NEW.condition
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.condition IS NULL
     OR NEW.condition NOT IN ('Good', 'Fair', 'Needs repair', 'Unknown') THEN
    RAISE EXCEPTION 'facility condition % is not a default condition (Good, Fair, Needs repair, Unknown)',
      NEW.condition
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_institution_infrastructure_condition_guard ON institution_infrastructure;
CREATE TRIGGER trg_institution_infrastructure_condition_guard
  BEFORE INSERT OR UPDATE OF condition ON institution_infrastructure
  FOR EACH ROW EXECUTE FUNCTION institution_infrastructure_condition_guard();
ALTER TABLE institution_infrastructure
  DROP CONSTRAINT IF EXISTS institution_infrastructure_condition_check;
