/**
 * WS4 multi-board compliance export pack registry.
 *
 * Field maps and required subjects for CBSE, ICSE, and MH-STATE.
 * Packs are versioned so golden fixtures can pin a revision.
 */

export type BoardPackCode = 'CBSE' | 'ICSE' | 'MH-STATE';

export type BoardPackField = {
  /** Internal source key */
  source: string;
  /** Board-facing column / JSON key */
  exportKey: string;
  /** Human label for UI / PDF-lite */
  label: string;
  required: boolean;
};

/** Statutory PR-CBSE: CBSE class levels (registration IX/XI, List of Candidates X/XII). */
export type BoardCandidateClassLevel = 'IX' | 'X' | 'XI' | 'XII';

/**
 * Where a candidate-data layout comes from. Same shape as the report package's
 * FormatSource (kept here so the gradebook does not depend on the report package).
 * `unverified`: the board's upload template was not obtained.
 */
export type BoardFormatSource = {
  title: string;
  url: string;
  version: string;
  retrievedOn: string;
  status: 'unverified';
  note: string;
};

export type BoardCandidateField = BoardPackField & {
  /** A missing value is not a gap when the field with this `source` is held. */
  orField?: string;
  /** Pattern a held value must match (else it is reported as invalid). */
  pattern?: string;
};

/** Candidate data a board collects from the school, in the export's column order. */
export type BoardCandidateSpec = {
  kind: 'registration' | 'loc';
  name: string;
  /** Board session the spec was read for. */
  version: '2026-27';
  classLevels: readonly BoardCandidateClassLevel[];
  fields: readonly BoardCandidateField[];
  /** Each subject code must match this pattern; others are reported, never dropped. */
  subjectCodePattern: string;
  formatSource: BoardFormatSource;
};

const CBSE_CANDIDATE_FIELDS: readonly BoardCandidateField[] = [
  {
    source: 'candidateName',
    exportKey: 'candidate_name',
    label: "Candidate's name (as per admission register)",
    required: true,
  },
  { source: 'motherName', exportKey: 'mother_name', label: "Mother's name", required: true },
  {
    source: 'fatherName',
    exportKey: 'father_name',
    label: "Father's name",
    required: true,
    orField: 'guardianName',
  },
  { source: 'guardianName', exportKey: 'guardian_name', label: "Guardian's name", required: false },
  {
    source: 'dateOfBirth',
    exportKey: 'date_of_birth',
    label: 'Date of birth (DD/MM/YYYY)',
    required: true,
  },
  { source: 'gender', exportKey: 'gender', label: 'Gender', required: true },
  {
    source: 'socialCategory',
    exportKey: 'category',
    label: 'Category (General/SC/ST/OBC)',
    required: true,
  },
  { source: 'cwsn', exportKey: 'cwsn', label: 'CWSN / PwD type', required: false },
  { source: 'minority', exportKey: 'minority', label: 'Minority', required: false },
  {
    source: 'singleGirlChild',
    exportKey: 'single_girl_child',
    label: 'Single girl child',
    required: false,
  },
  {
    source: 'apaarId',
    exportKey: 'apaar_id',
    label: 'APAAR ID',
    required: false,
    pattern: '^\\d{12}$',
  },
  {
    source: 'subjectCodes',
    exportKey: 'subject_codes',
    label: 'Subject codes (in order)',
    required: true,
  },
];

/**
 * Statutory PR-CBSE: CBSE Class IX/XI registration and Class X/XII List of
 * Candidates (LOC) data. The fields are the data items the 2026-27 circulars
 * name; the upload Excel templates are only inside the school's Pariksha
 * Sangam login, so the layout is unverified (decision v).
 */
export const CBSE_CANDIDATE_SPECS: { registration: BoardCandidateSpec; loc: BoardCandidateSpec } = {
  registration: {
    kind: 'registration',
    name: 'CBSE Class IX/XI registration data',
    version: '2026-27',
    classLevels: ['IX', 'XI'],
    fields: CBSE_CANDIDATE_FIELDS,
    subjectCodePattern: '^\\d{3}$',
    formatSource: {
      title:
        'CBSE notification: online registration of students of Class IX and XI, session 2026-27',
      url: 'https://www.cbse.gov.in/cbsenew/documents/Notification_Class_IX_XI_Registration_26_24122026.pdf',
      version: 'Session 2026-27 (file dated 24-12-2026)',
      retrievedOn: '2026-12-29',
      status: 'unverified',
      note:
        'Data items read from the notification text (items 15, 32-34 and Annexure-B: full names of candidate, ' +
        'mother and father/guardian, date of birth as per the admission register, subjects and codes, CWSN ' +
        'category, APAAR ID optional). The upload Excel file is downloaded inside the school login and was not ' +
        'obtained, so column names and order are ours. PDF SHA-256 ' +
        '91ab1f98f44cc974b688a26b92ed79f2f868d1447e9e3e48d3cc7ca5b8a32015.',
    },
  },
  loc: {
    kind: 'loc',
    name: 'CBSE Class X/XII List of Candidates (LOC) data',
    version: '2026-27',
    classLevels: ['X', 'XII'],
    fields: [
      {
        source: 'cbseRegistrationNo',
        exportKey: 'registration_no',
        label: 'CBSE registration no (Class IX/XI)',
        required: false,
      },
      ...CBSE_CANDIDATE_FIELDS,
    ],
    subjectCodePattern: '^\\d{3}$',
    formatSource: {
      title:
        'CBSE notification CBSE/LOC/X-XII/2026-2027: submission of List of Candidates for the Class X/XII examination 2027',
      url: 'https://www.cbse.gov.in/cbsenew/documents/LOC_2627_21092026.pdf',
      version: 'Notification dated 17-09-2026 (file dated 21-09-2026)',
      retrievedOn: '2026-12-29',
      status: 'unverified',
      note:
        'The notification PDF (SHA-256 da64427d4d41ec851520c16fedbe6b1a6fe6f23e30dd717a02d1f37633c10f04) and the ' +
        'prior intimation of 10-09-2026 (LOC_Prior_Information_10092026.pdf) are scanned images; the data items ' +
        '(full name as per admission register, date of birth, gender, category, parents names, subjects) were read ' +
        'from search-result text of those files, not checked field by field. The LOC template inside the school ' +
        'login was not obtained.',
    },
  },
};

export type BoardPackDefinition = {
  code: BoardPackCode;
  name: string;
  version: string;
  /** Subject assessment codes that must be present for every candidate */
  requiredSubjects: readonly string[];
  /** Optional electives — missing does not block export */
  optionalSubjects: readonly string[];
  /**
   * PRC-H064: per-board subject pass mark (out of the subject's max). Used to
   * derive PASS/FAIL instead of a hard-coded 33 for every board.
   */
  passMark: number;
  marksheetFields: readonly BoardPackField[];
  examResultFields: readonly BoardPackField[];
  terminology: {
    studentId: string;
    schoolCode: string;
    centreCode: string;
    marks: string;
    grade: string;
    result: string;
  };
  securityMark: string;
  /** Statutory PR-CBSE: candidate registration / LOC data (CBSE only). */
  candidateDataSpecs?: { registration: BoardCandidateSpec; loc: BoardCandidateSpec };
};

export const BOARD_PACKS: Record<BoardPackCode, BoardPackDefinition> = {
  CBSE: {
    code: 'CBSE',
    name: 'CBSE marksheet & exam results pack',
    version: '2026.1',
    requiredSubjects: ['ENG', 'MATH', 'SCI', 'SST'],
    optionalSubjects: ['LANG2', 'IT'],
    passMark: 33,
    marksheetFields: [
      { source: 'nationalId', exportKey: 'roll_no', label: 'Roll No', required: true },
      {
        source: 'studentName',
        exportKey: 'candidate_name',
        label: 'Candidate Name',
        required: true,
      },
      {
        source: 'affiliationCode',
        exportKey: 'affiliation_no',
        label: 'Affiliation No',
        required: true,
      },
      { source: 'centreCode', exportKey: 'centre_no', label: 'Centre No', required: true },
      {
        source: 'subjectMarks',
        exportKey: 'subject_marks',
        label: 'Subject Marks',
        required: true,
      },
      {
        source: 'subjectGrades',
        exportKey: 'subject_grades',
        label: 'Subject Grades',
        required: true,
      },
      { source: 'result', exportKey: 'result', label: 'Result', required: true },
    ],
    examResultFields: [
      { source: 'nationalId', exportKey: 'roll_no', label: 'Roll No', required: true },
      { source: 'centreCode', exportKey: 'centre_no', label: 'Centre No', required: true },
      { source: 'subjectCode', exportKey: 'subject_code', label: 'Subject Code', required: true },
      {
        source: 'marksObtained',
        exportKey: 'marks_obtained',
        label: 'Marks Obtained',
        required: true,
      },
      { source: 'grade', exportKey: 'grade', label: 'Grade', required: true },
    ],
    terminology: {
      studentId: 'Roll No',
      schoolCode: 'Affiliation No',
      centreCode: 'Centre No',
      marks: 'Marks Obtained',
      grade: 'Grade',
      result: 'Result',
    },
    securityMark: 'CBSE-OFFICIAL-PACK-v2026.1',
    candidateDataSpecs: CBSE_CANDIDATE_SPECS,
  },
  ICSE: {
    code: 'ICSE',
    name: 'ICSE marksheet & exam results pack',
    version: '2026.1',
    requiredSubjects: ['ENG', 'MATH', 'SCI', 'HIST'],
    optionalSubjects: ['GEO', 'COMP'],
    passMark: 35,
    marksheetFields: [
      { source: 'nationalId', exportKey: 'unique_id', label: 'Unique ID', required: true },
      {
        source: 'studentName',
        exportKey: 'candidate_name',
        label: 'Candidate Name',
        required: true,
      },
      { source: 'affiliationCode', exportKey: 'school_code', label: 'School Code', required: true },
      { source: 'centreCode', exportKey: 'centre_code', label: 'Centre Code', required: true },
      { source: 'subjectMarks', exportKey: 'papers', label: 'Paper Marks', required: true },
      { source: 'subjectGrades', exportKey: 'grades', label: 'Grades', required: true },
      { source: 'result', exportKey: 'pass_fail', label: 'Pass/Fail', required: true },
    ],
    examResultFields: [
      { source: 'nationalId', exportKey: 'unique_id', label: 'Unique ID', required: true },
      { source: 'centreCode', exportKey: 'centre_code', label: 'Centre Code', required: true },
      { source: 'subjectCode', exportKey: 'paper_code', label: 'Paper Code', required: true },
      { source: 'marksObtained', exportKey: 'marks', label: 'Marks', required: true },
      { source: 'grade', exportKey: 'grade', label: 'Grade', required: true },
    ],
    terminology: {
      studentId: 'Unique ID',
      schoolCode: 'School Code',
      centreCode: 'Centre Code',
      marks: 'Marks',
      grade: 'Grade',
      result: 'Pass/Fail',
    },
    securityMark: 'CISCE-ICSE-PACK-v2026.1',
  },
  'MH-STATE': {
    code: 'MH-STATE',
    name: 'Maharashtra State Board marksheet & exam results pack',
    version: '2026.1',
    requiredSubjects: ['ENG', 'MATH', 'SCI', 'SOC'],
    optionalSubjects: ['MAR', 'IT'],
    passMark: 35,
    marksheetFields: [
      { source: 'nationalId', exportKey: 'seat_no', label: 'Seat No', required: true },
      { source: 'studentName', exportKey: 'student_name', label: 'Student Name', required: true },
      {
        source: 'affiliationCode',
        exportKey: 'school_index',
        label: 'School Index',
        required: true,
      },
      { source: 'centreCode', exportKey: 'centre_code', label: 'Centre Code', required: true },
      {
        source: 'subjectMarks',
        exportKey: 'subject_marks',
        label: 'Subject Marks',
        required: true,
      },
      {
        source: 'subjectGrades',
        exportKey: 'class_awarded',
        label: 'Class Awarded',
        required: true,
      },
      { source: 'result', exportKey: 'result', label: 'Result', required: true },
    ],
    examResultFields: [
      { source: 'nationalId', exportKey: 'seat_no', label: 'Seat No', required: true },
      { source: 'centreCode', exportKey: 'centre_code', label: 'Centre Code', required: true },
      { source: 'subjectCode', exportKey: 'subject_code', label: 'Subject Code', required: true },
      { source: 'marksObtained', exportKey: 'marks', label: 'Marks', required: true },
      { source: 'grade', exportKey: 'class', label: 'Class', required: true },
    ],
    terminology: {
      studentId: 'Seat No',
      schoolCode: 'School Index',
      centreCode: 'Centre Code',
      marks: 'Marks',
      grade: 'Class',
      result: 'Result',
    },
    securityMark: 'MSBSHSE-MH-PACK-v2026.1',
  },
};

export function listBoardPacks(): BoardPackDefinition[] {
  return Object.values(BOARD_PACKS);
}

export function getBoardPack(code: string): BoardPackDefinition | null {
  const key = code.toUpperCase() as BoardPackCode;
  return BOARD_PACKS[key] ?? null;
}

export function isBoardPackCode(code: string): code is BoardPackCode {
  return code.toUpperCase() in BOARD_PACKS;
}
