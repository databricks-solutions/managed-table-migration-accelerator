import { count } from './remainingWork.pure';

/** A count as it arrives from the query: a number, or the string AppKit's transport sends. */
type WireCount = number | string;

export interface EstateSublineInput {
  /** Planned estate = wave_plan ⋈ manifest (`estate_total_tables`). */
  planned: WireCount;
  /** Discovered estate = COUNT(table_manifest) (`estate_discovered_tables`); superset of planned. */
  discovered: WireCount;
  /** Distinct schemas in the planned estate (`estate_total_schemas`). */
  schemas: WireCount;
  /** Tables migrated so far, cumulative (`estate_migrated_tables`) — the same count as the Migrated tile. */
  migrated: WireCount;
  /** Whole-estate remaining (`estate_remaining_tables`). */
  remaining: WireCount;
  /** Published held count, not the difference between discovered and planned. */
  heldBack?: WireCount | null;
}

/** Estate totals describe progress, not how many tables are targeted or whether work is finished. */
export function estateSubline(input: EstateSublineInput): string {
  const planned = count(input.planned);
  const discovered = count(input.discovered);
  const schemas = count(input.schemas);
  const migrated = count(input.migrated);
  const remaining = count(input.remaining);
  const held = count(input.heldBack);
  if (planned === null || discovered === null || schemas === null || migrated === null || remaining === null
    || planned > discovered || planned - migrated !== remaining || (planned > 0 && !schemas)) {
    return 'Migration counts unavailable';
  }
  const facts = [planned ? `${migrated} of ${planned} planned ${planned === 1 ? 'table' : 'tables'} migrated` : '0 planned tables'];
  if (held) facts.push(`${held} held for review`);
  if (planned) facts.push(`${remaining} left to convert`);
  if (discovered > planned) facts.push(`${discovered} discovered`);
  if (schemas) facts.push(`${schemas} ${schemas === 1 ? 'schema' : 'schemas'} in plan`);
  return facts.join(' · ');
}

/** A schema check can include sibling groups. Only an exact wave pin identifies one group. */
export function scopeChipLabel(selectorKind: string | null | undefined): string | null {
  switch (selectorKind) {
    case 'target_schema':
      return 'Whole schema';
    case 'wave_id':
      return 'One group';
    case 'bucket':
      return 'This bucket';
    default:
      return null;
  }
}

/** The estate row fields the "Where the migration stands" tiles read (`migration_next_actions`). */
export interface SituationTilesInput {
  estate_pct_migrated: WireCount | null;
  estate_pct_validated: WireCount | null;
  estate_migrated_tables: WireCount | null;
  estate_validated_tables: WireCount | null;
  estate_converted?: WireCount | null;
  estate_remaining_tables: WireCount | null;
  estate_total_tables: WireCount | null;
  schemas_blocked: WireCount | null;
  estate_total_schemas: WireCount | null;
}

export interface SituationTile {
  label: string;
  /** The headline number. */
  value: string;
  /** What the number is out of, or its unit ("of 121", "tables"). */
  unit: string | null;
  /** Published percentage or count awaiting validation, if available. */
  caption: string | null;
}

/**
 * The four estate tiles. Every count says what it is out of, so a percentage never stands beside
 * a bare count with no total. The labels keep the words the browser checks read (e2e C1.1:
 * "Migrated", "Validated", "Remaining", "Schemas blocked"). Pure presentation of the conductor's
 * precomputed estate row: no aggregation.
 */
export function situationTiles(n: SituationTilesInput): SituationTile[] {
  const planned = count(n.estate_total_tables);
  const migrated = count(n.estate_migrated_tables);
  const validated = count(n.estate_validated_tables);
  const remaining = count(n.estate_remaining_tables);
  const awaiting = count(n.estate_converted);
  const schemas = count(n.estate_total_schemas);
  const value = (v: number | null) => v === null ? 'Unknown' : String(v);
  const unit = planned === null ? null : `of ${planned}`;
  const pct = (v: WireCount | null, tables: number | null) => {
    if (!planned || tables === null || tables > planned || !/^\d+(?:\.\d+)?$/.test(String(v))
      || Number(v) > 100 || (Number(v) === 100 && tables !== planned)) return null;
    return `${v}%`;
  };
  return [
    { label: 'Migrated', value: value(migrated), unit, caption: pct(n.estate_pct_migrated, migrated) },
    {
      label: 'Validated',
      value: value(validated),
      unit,
      caption: awaiting ? `${awaiting} awaiting validation` : pct(n.estate_pct_validated, validated),
    },
    {
      label: 'Remaining to convert',
      value: value(remaining),
      unit: remaining === null ? null : remaining === 1 ? 'table' : 'tables',
      caption: null,
    },
    {
      label: 'Schemas blocked in plan',
      value: value(count(n.schemas_blocked)),
      unit: schemas === null ? null : `of ${schemas}`,
      caption: null,
    },
  ];
}
