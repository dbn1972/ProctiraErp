/**
 * Heuristic data-class tagger for the t10 field inventory. Proposes classes
 * from table and column names only; build-field-inventory.ts joins the result
 * with the privacy registry and the reviewed overrides (tag-overrides.json),
 * and every entry says whether its tags are heuristic or reviewed.
 */
import type { FieldClass } from '../canary.js';

export interface ColumnInfo {
  table: string;
  column: string;
  /** information_schema data_type (e.g. text, jsonb, uuid, character varying). */
  dataType: string;
}

export interface TagResult {
  classes: FieldClass[];
  /** Which heuristic produced each class (for review). */
  reasons: string[];
}

/** Tables whose rows describe or are about a person (student, guardian, staff, applicant, user). */
const PERSON_TABLE =
  /^(students|staff|student_|staff_|guardian_|parent_|admission_|enquiry_|hr_|user_sessions|refresh_tokens|notification|comms_|counselling|health_|transfer_records|scholarship_applications|transport_student|transport_bus_attendance|hostel_(assignments|leaves|visitors|attendance)|gate_passes|library_(loans|holds|fines)|developer_portal_accounts|attendance_(leave_requests|regularisation_requests)|exam_seating|examination_candidate|lms_submissions|report_card_teacher_comments|transcript_issuances|student_lifecycle)/;
/** Person tables whose rows are reference data, not people. */
const NOT_PERSON_TABLE =
  /^(hr_appraisal_templates|hr_training_programs|hr_training_sessions|parent_fee_plans|health_screening_programs|admission_form_configurations|admission_interview_slots|notification_templates|notification_rules|attendance_leave_types|comms_campaigns|comms_circulars)$/;
/** Tables whose rows are about a child (student-linked). */
const CHILD_TABLE =
  /^(students|student_|guardian_|parent_child|parent_consents|admission_|enquiry_|counselling|health_|transfer_records|scholarship_applications|transport_student|transport_bus_attendance|hostel_(assignments|leaves|visitors|attendance)|gate_passes|exam_seating|examination_candidate|report_card_teacher_comments|transcript_issuances|merit_list_entries|lms_submissions|attendance_(leave_requests|regularisation_requests)|library_(loans|holds|fines))/;
const HEALTH_TABLE = /^(health_|counselling_)/;
/** System sinks whose json columns can carry copies of personal data. */
const SINK_TABLE =
  /^(audit_(log_entries|log_archive|ingest_queue)|transactional_outbox|scholarship_fee_outbox|search_index_documents|control_plane_documents|developer_portal_webhook_deliveries|developer_portal_analytics_events|transport_alerts|notifications)$/;

const TEXTUAL =
  /^(text|character varying|character|jsonb|json|ARRAY|date|timestamp with time zone)$/;
const NUMERIC = /^(numeric|integer|bigint|double precision|real)$/;

const PERSON_NAME =
  /^(first_name|last_name|middle_name|full_name|display_name|user_name|student_name|guardian_name|parent_name|father_name|mother_name|applicant_name|visitor_name|assessor_name|instructor_name|contact_name|recipient_label)$/;
/** Exact `name` is personal only where the row is a person. */
const PERSON_ENTITY_TABLE = /^(students|staff|developer_portal_accounts|hostel_visitors)$/;

const IDENTIFIER =
  /(national_id|aadhaar|aadhar|apaar|passport|identity_number|identity_doc|pan_number|^uan$|voter|licen[cs]e_no|board_registration|admission_number|admission_no|roll_no|roll_number|enrol(l)?ment_no|pen_number|policy_number)/;
const CONTACT =
  /(phone|mobile|email|street|pincode|postcode|postal|whatsapp|emergency_contact|^address$|_address$|recipient_label)/;
const PERSONAL_ATTR =
  /(date_of_birth|^dob$|gender|religion|caste|nationality|mother_tongue|photo|^signature$|ip_address|created_by_ip|user_agent|push_token|device_token|biometric|fingerprint|object_key|attachment_url|document_ref|file_name|relationship|court_order_ref|offboard_reason)/;
const LOCATION = /(latitude|longitude|location)/;
const HEALTH_NAME =
  /(allerg|diagnos|medicat|medical|symptom|treatment|vaccin|immunis|immuniz|disab|special_need|counsel|case_notes|illness|injur|prescri|therapy|referral|accommodation)/;
const HEALTH_MEASURE = /^(height|weight|bmi|vision_left|vision_right|hearing.*)$/;
const FINANCIAL =
  /(bank|ifsc|account_number|account_no|upi|salary|gross|net_pay|deduction|income|pf_|esi_|tds|ctc|_cents$|payment_ref|invoice_number|receipt_number|lines_json|trial_balance)/;
const FREE_TEXT =
  /(^|_)(notes|note|remarks|comment|comments|description|reason|body|message|feedback|justification|narrative|details|subject|findings|recommendations|outcome|answers)$/;
const JSON_BLOB =
  /^(custom_data|custom_fields|profile|payload|metadata|before_values|after_values|data|variables|responses|form_data|documents|result|scores)$/;

/** Columns never tagged: keys and bookkeeping (identifier names are checked first). */
const SKIP =
  /^(id|tenant_id|created_at|updated_at|deleted_at|version|status|search_vector)$|_id$|_ids$|_at$|_by$|_hash$|_hmac$|_key$/;

export function isPersonTable(table: string): boolean {
  return PERSON_TABLE.test(table) && !NOT_PERSON_TABLE.test(table);
}

export function isChildTable(table: string): boolean {
  return CHILD_TABLE.test(table) && !NOT_PERSON_TABLE.test(table);
}

export function tagColumn(c: ColumnInfo): TagResult {
  const col = c.column.toLowerCase();
  const t = c.table;
  const out = new Map<FieldClass, string>();
  const add = (cls: FieldClass, reason: string) => {
    if (!out.has(cls)) out.set(cls, `${cls}: ${reason}`);
  };
  const textual = TEXTUAL.test(c.dataType);
  const numeric = NUMERIC.test(c.dataType);
  if (!textual && !numeric) return { classes: [], reasons: [] };
  const person = isPersonTable(t);
  const health = HEALTH_TABLE.test(t);

  if (textual && IDENTIFIER.test(col) && (person || health)) add('identifier', 'identifier name');
  if (SKIP.test(col) && col !== 'object_key' && !out.has('identifier')) {
    return { classes: [], reasons: [] };
  }
  if (textual && person && CONTACT.test(col) && !/ip_address/.test(col))
    add('contact', 'contact name');
  if (textual && (PERSON_NAME.test(col) || (col === 'name' && PERSON_ENTITY_TABLE.test(t)))) {
    add('personal', 'person name');
  }
  if (textual && (person || SINK_TABLE.test(t)) && PERSONAL_ATTR.test(col)) {
    add('personal', 'personal attribute');
  }
  if (textual && person && LOCATION.test(col)) add('personal', 'location of a person');
  if ((textual || numeric) && health && (HEALTH_NAME.test(col) || HEALTH_MEASURE.test(col))) {
    add('health', 'health name');
  }
  if (textual && !health && person && HEALTH_NAME.test(col)) add('health', 'health name');
  if (
    (numeric || textual) &&
    FINANCIAL.test(col) &&
    (person ||
      /fee|payroll|salary|scholarship|refund|write_off|concession|credit_note|ledger|reconciliation|fine|invoice|receipt|payment/.test(
        t,
      ))
  ) {
    add('financial', 'financial name');
  }
  if (textual && person && FREE_TEXT.test(col)) add('personal', 'free text about a person');
  if (
    textual &&
    /json|ARRAY/.test(c.dataType) &&
    JSON_BLOB.test(col) &&
    (person || SINK_TABLE.test(t))
  ) {
    add('personal', 'json that may carry personal data');
  }
  if (
    textual &&
    health &&
    /^(text|character varying|jsonb)$/.test(c.dataType) &&
    !out.has('health')
  ) {
    add('health', 'text column of a health table');
  }
  if (out.size > 0 && isChildTable(t)) add('child', 'row describes a student');
  const order: FieldClass[] = ['personal', 'child', 'health', 'financial', 'contact', 'identifier'];
  const classes = order.filter((x) => out.has(x));
  return { classes, reasons: classes.map((x) => out.get(x) ?? '') };
}
