import { t } from "../i18n";
import type { CategoryId, Lang } from "../model";

/**
 * Label key of a category: the dictionary is keyed `cat.<id>` for every `CategoryId`
 * (`tests/i18n-keys.test.ts` asserts all of them exist), so the map lives in the id type
 * instead of a 16-line table that could drift.
 */
export function categoryLabelKey(id: CategoryId): string {
	return `cat.${id}`;
}

/**
 * Label key of a browser group: groups reuse the category label except the base group,
 * which has its own label because it aggregates six system categories.
 */
export function groupLabelKey(group: CategoryId): string {
	return group === "systemBase" ? "browser.system" : `cat.${group}`;
}

export function categoryLabel(lang: Lang, id: CategoryId): string {
	return t(lang, { key: categoryLabelKey(id) });
}
