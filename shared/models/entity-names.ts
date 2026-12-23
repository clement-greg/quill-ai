import { Entity, EntityReference } from './entity.model';

/** The fields that decide how an entity is referred to in text. */
export type NamedEntity = Pick<Entity,
    'id' | 'name' | 'type' | 'title' | 'firstName' | 'lastName' | 'nickname' | 'aliases'>;

export interface ResolvedEntityNames {
    title?: string;
    firstName?: string;
    lastName?: string;
    nickname?: string;
}

/** An entity's name parts, with first/last name derived from the full name when not given. */
export function resolveEntityNames(entity: NamedEntity): ResolvedEntityNames {
    if (entity.type !== 'PERSON') return { nickname: entity.nickname };
    const parts = entity.name.trim().split(/\s+/);
    return {
        title: entity.title,
        firstName: entity.firstName || (parts.length >= 2 ? parts[0] : undefined),
        lastName: entity.lastName || (parts.length >= 2 ? parts[parts.length - 1] : undefined),
        nickname: entity.nickname,
    };
}

/** The text a reference of this type shows, or null when the entity has no such name. */
export function entityReferenceText(entity: NamedEntity, refType: EntityReference): string | null {
    const { title, firstName, lastName, nickname } = resolveEntityNames(entity);
    switch (refType) {
        case 'full-name': return entity.name || null;
        case 'first-name': return firstName || null;
        case 'last-name': return lastName || null;
        case 'nickname': return nickname || null;
        case 'title-full-name': return title && entity.name ? `${title} ${entity.name}` : null;
        case 'title-last-name': return title && lastName ? `${title} ${lastName}` : null;
        default: return null;
    }
}

/** Replaces each of the entity's old names inside a free-form reference with its new one. */
function renameWithin(text: string, previous: NamedEntity, entity: NamedEntity): string {
    if (entity.aliases?.includes(text)) return text;
    const before = resolveEntityNames(previous);
    const after = resolveEntityNames(entity);
    const renames = new Map<string, string>();
    const add = (from: string | undefined, to: string | undefined) => {
        // Unchanged names stay in: the longest match wins, so they shield their parts.
        if (from && to && !renames.has(from)) renames.set(from, to);
    };
    add(previous.name, entity.name);
    add(before.nickname, after.nickname);
    add(before.firstName, after.firstName);
    add(before.lastName, after.lastName);
    add(before.title, after.title);
    if (renames.size === 0) return text;
    const pattern = [...renames.keys()]
        .sort((a, b) => b.length - a.length)
        .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|');
    return text.replace(
        new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, 'gu'),
        match => renames.get(match)!,
    );
}

const decodeText = (html: string): string => html
    .replace(/&nbsp;|\u00A0/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

const encodeText = (text: string): string =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A span holding only text, optionally inside simple formatting (`<em>` etc.). */
const TEXT_SPAN = /(<span\b([^<>]*)>(?:<(?:em|strong|i|b|u)\b[^<>]*>)*)([^<]*)((?:<\/(?:em|strong|i|b|u)>)*<\/span>)/gi;

/**
 * Brings the entity references in chapter or note HTML in line with the
 * entities' current names. Everything else in the HTML is left untouched.
 *
 * A reference stores which name it uses, so its text can be rebuilt from the
 * entity alone. One that doesn't (`other`), or whose name the entity no longer
 * has, can only be updated when `previous` holds the entity as it was before
 * the change; otherwise it keeps its text. So does a reference that differs
 * from the name only in letter case, which is the author's styling.
 */
export function syncEntityReferences(
    html: string,
    entities: readonly NamedEntity[],
    previous: readonly NamedEntity[] = [],
): string {
    if (!html || entities.length === 0) return html;
    return html.replace(TEXT_SPAN, (whole, open: string, attrs: string, inner: string, close: string) => {
        const refType = /\bdata-reference-type="([^"]*)"/i.exec(attrs)?.[1] as EntityReference | undefined;
        const id = /\bdata-id="([^"]*)"/i.exec(attrs)?.[1];
        const entity = refType && id ? entities.find(e => e.id === id) : undefined;
        if (!refType || !entity) return whole;

        const text = decodeText(inner);
        const old = previous.find(e => e.id === id);
        const expected = entityReferenceText(entity, refType);
        let next: string;
        if (expected === null) {
            next = old ? renameWithin(text, old, entity) : text;
        } else if (text.toLowerCase() === expected.toLowerCase()) {
            // Only the entity's own change of case (Mcdonald → McDonald) is applied.
            next = old && entityReferenceText(old, refType) === text ? expected : text;
        } else {
            next = expected;
        }
        return next === text ? whole : `${open}${encodeText(next)}${close}`;
    });
}

/**
 * First and last name after the full name was edited. A part that was simply
 * taken from the old full name follows the new one; a part the author set to
 * something else is kept.
 */
export function renamedNameParts(
    previousName: string,
    entity: Pick<Entity, 'name' | 'firstName' | 'lastName'>,
): { firstName: string; lastName: string } {
    const split = (name: string) => {
        const parts = name.trim().split(/\s+/).filter(Boolean);
        const many = parts.length >= 2;
        return {
            given: many ? parts.slice(0, -1).join(' ') : parts[0] ?? '',
            first: parts[0] ?? '',
            last: many ? parts[parts.length - 1]! : '',
        };
    };
    const old = split(previousName);
    const now = split(entity.name);
    const firstName = entity.firstName?.trim() ?? '';
    const lastName = entity.lastName?.trim() ?? '';
    if (!firstName && !lastName) return { firstName: now.given, lastName: now.last };
    return {
        firstName: firstName === old.given ? now.given : firstName === old.first ? now.first : firstName,
        lastName: lastName === old.last ? now.last : lastName,
    };
}
