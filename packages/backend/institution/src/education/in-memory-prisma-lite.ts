/**
 * In-memory PrismaClient look-alike for the academics services (G-901).
 *
 * `AcademicPeriodService`, `GradeService`, `ClassService` and `SubjectService`
 * were written directly against `PrismaClient`. Before G-901 they were only
 * reachable in the standalone service with a real database, so the gateway
 * never mounted them. This shim implements the narrow Prisma surface those
 * services use (`findUnique` / `findFirst` / `findMany` / `create` / `update` /
 * `delete` with flat equality `where`, compound-unique `where`, `deletedAt:
 * null`, single-key `orderBy` and to-one relation `include` / `include.select`
 * for the relations declared below) so the routes can be mounted without
 * `DATABASE_URL` (dev / unit tests) and behave like the Prisma path.
 *
 * `institution.findFirst` delegates to the {@link InstitutionRepository} so the
 * class / subject services validate against the same in-memory institutions
 * the `/institutions` routes create.
 */
import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@proctira/database';

import type { InstitutionRepository } from '../institution-repository.js';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;
type OrderBy = Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>;

/** `include: { rel: true }` or `include: { rel: { select: { field: true } } }`. */
type Include = Record<string, boolean | { select?: Record<string, boolean> }>;

interface FindArgs {
  where?: Where;
  orderBy?: OrderBy;
  take?: number;
  skip?: number;
  include?: Include;
}

/**
 * A to-one relation resolved by foreign key, as Prisma does for `include`
 * (the related row is returned whatever its `deletedAt`; a null or dangling
 * key gives `null`).
 */
interface Relation {
  foreignKey: string;
  target: () => ModelTable;
}

function isPlainObject(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !(value instanceof Date);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    const ta =
      a instanceof Date
        ? a.getTime()
        : a === null || a === undefined
          ? a
          : new Date(String(a)).getTime();
    const tb =
      b instanceof Date
        ? b.getTime()
        : b === null || b === undefined
          ? b
          : new Date(String(b)).getTime();
    return ta === tb;
  }
  return a === b;
}

/** Flat-equality matcher covering the operators the academics services use. */
function matches(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    const actual = row[key];
    if (isPlainObject(expected)) {
      // Compound unique (`tenantId_code: { tenantId, code }`) — the row has the
      // component columns, not the synthetic key.
      if (!(key in row) && key.includes('_')) {
        if (!matches(row, expected)) return false;
        continue;
      }
      // Operator object: { not, in, notIn, equals }
      if ('equals' in expected && !valuesEqual(actual, expected['equals'])) return false;
      if ('not' in expected && valuesEqual(actual, expected['not'])) return false;
      if (Array.isArray(expected['in']) && !expected['in'].some((v) => valuesEqual(actual, v)))
        return false;
      if (Array.isArray(expected['notIn']) && expected['notIn'].some((v) => valuesEqual(actual, v)))
        return false;
      continue;
    }
    if (!valuesEqual(actual, expected)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: OrderBy | undefined): Row[] {
  if (!orderBy) return rows;
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      for (const [field, direction] of Object.entries(clause)) {
        const av = a[field];
        const bv = b[field];
        if (valuesEqual(av, bv)) continue;
        const cmp =
          av instanceof Date && bv instanceof Date
            ? av.getTime() - bv.getTime()
            : typeof av === 'number' && typeof bv === 'number'
              ? av - bv
              : String(av).localeCompare(String(bv));
        return direction === 'desc' ? -cmp : cmp;
      }
    }
    return 0;
  });
}

class NotFoundRecord extends Error {
  code = 'P2025';
  constructor() {
    super('Record to update not found.');
  }
}

class ModelTable {
  private readonly rows = new Map<string, Row>();

  constructor(
    private readonly defaults: () => Row,
    private readonly relations: Record<string, Relation> = {},
  ) {}

  /** PRC-L476: attach `include`d relations the way Prisma does. */
  private withIncludes(row: Row, include: Include | undefined): Row {
    if (!include) return { ...row };
    const out: Row = { ...row };
    for (const [name, spec] of Object.entries(include)) {
      if (!spec) continue;
      const relation = this.relations[name];
      if (!relation) {
        throw new Error(`in-memory prisma: unknown relation '${name}' in include`);
      }
      const key = row[relation.foreignKey];
      const related = typeof key === 'string' ? relation.target().peek(key) : null;
      if (!related) {
        out[name] = null;
        continue;
      }
      const select = typeof spec === 'object' ? spec.select : undefined;
      out[name] = select
        ? Object.fromEntries(
            Object.entries(select)
              .filter(([, on]) => on)
              .map(([field]) => [field, related[field]]),
          )
        : related;
    }
    return out;
  }

  /** Row by primary key, for relation resolution. */
  peek(id: string): Row | null {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async findUnique(args: { where: Where; include?: Include }): Promise<Row | null> {
    return this.findFirst(args);
  }

  async findFirst(args: FindArgs = {}): Promise<Row | null> {
    const found = sortRows(
      Array.from(this.rows.values()).filter((r) => matches(r, args.where)),
      args.orderBy,
    );
    return found[0] ? this.withIncludes(found[0], args.include) : null;
  }

  async findMany(args: FindArgs = {}): Promise<Row[]> {
    let rows = sortRows(
      Array.from(this.rows.values()).filter((r) => matches(r, args.where)),
      args.orderBy,
    );
    if (args.skip) rows = rows.slice(args.skip);
    if (args.take !== undefined) rows = rows.slice(0, args.take);
    return rows.map((r) => this.withIncludes(r, args.include));
  }

  async count(args: FindArgs = {}): Promise<number> {
    return Array.from(this.rows.values()).filter((r) => matches(r, args.where)).length;
  }

  async create(args: { data: Row; include?: Include }): Promise<Row> {
    const now = new Date();
    const row: Row = {
      ...this.defaults(),
      ...args.data,
      id: (args.data['id'] as string | undefined) ?? randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row['id'] as string, row);
    return this.withIncludes(row, args.include);
  }

  /** PRT-T10-6: set-based insert used by the rollover enrolment writes. */
  async createMany(args: { data: Row[] }): Promise<{ count: number }> {
    for (const data of args.data) await this.create({ data });
    return { count: args.data.length };
  }

  async update(args: { where: Where; data: Row; include?: Include }): Promise<Row> {
    const current = await this.findFirst({ where: args.where });
    if (!current) throw new NotFoundRecord();
    const next: Row = { ...current, ...args.data, updatedAt: new Date() };
    this.rows.set(next['id'] as string, next);
    return this.withIncludes(next, args.include);
  }

  updateMany(args: { where?: Where; data: Row }): Promise<{ count: number }> {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (matches(row, args.where)) {
        this.rows.set(id, { ...row, ...args.data, updatedAt: new Date() });
        count += 1;
      }
    }
    return Promise.resolve({ count });
  }

  async delete(args: { where: Where }): Promise<Row> {
    const current = await this.findFirst({ where: args.where });
    if (!current) throw new NotFoundRecord();
    this.rows.delete(current['id'] as string);
    return current;
  }

  async deleteMany(args: FindArgs = {}): Promise<{ count: number }> {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (matches(row, args.where)) {
        this.rows.delete(id);
        count += 1;
      }
    }
    return { count };
  }
}

export interface InMemoryAcademicsPrismaOptions {
  /** Used to resolve `prisma.institution.findFirst({ where: { id, tenantId } })`. */
  institutionRepository?: InstitutionRepository;
}

/**
 * Builds the in-memory academics client. Typed as `PrismaClient` because the
 * services only touch the delegates implemented here.
 */
export function createInMemoryAcademicsPrisma(
  options: InMemoryAcademicsPrismaOptions = {},
): PrismaClient {
  const soft = () => ({ deletedAt: null });
  // PRC-L476: staff backs the `class.classTeacher` relation include.
  const staff = new ModelTable(soft);
  const tables = {
    academicPeriod: new ModelTable(() => ({
      status: 'active',
      kind: 'year',
      parentId: null,
      version: 1,
      supersedesId: null,
      ...soft(),
    })),
    enrollment: new ModelTable(() => ({ status: 'ENROLLED', classId: null, exitedAt: null })),
    grade: new ModelTable(soft),
    class: new ModelTable(() => ({ capacity: null, classTeacherStaffId: null, ...soft() }), {
      classTeacher: { foreignKey: 'classTeacherStaffId', target: () => staff },
    }),
    subject: new ModelTable(soft),
    institutionSubject: new ModelTable(() => ({})),
    // PRC-L476: `ClassService.requireStaff()` calls `this.prisma.staff.findFirst(...)`
    // (empty by default, so an unseeded id is a NotFoundError, not a TypeError), and
    // `include: { classTeacher: { select } }` on class reads resolves against it.
    staff,
  };

  const institution = {
    findFirst: async (args: { where?: Where } = {}): Promise<Row | null> => {
      const repo = options.institutionRepository;
      const id = args.where?.['id'];
      const tenantId = args.where?.['tenantId'];
      if (!repo || typeof id !== 'string' || typeof tenantId !== 'string') return null;
      const entity = await repo.findById(id, tenantId);
      return entity ? ({ ...entity } as unknown as Row) : null;
    },
    findUnique: async (args: { where: Where }): Promise<Row | null> => institution.findFirst(args),
  };

  const client = {
    ...tables,
    institution,
    $connect: async () => undefined,
    $disconnect: async () => undefined,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client),
  };

  return client as unknown as PrismaClient;
}
