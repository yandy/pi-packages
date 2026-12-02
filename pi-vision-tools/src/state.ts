import type { Model } from "@earendil-works/pi-ai";
import { formatModelRef } from "@yandy0725/pi-shared/model";
import type { ResolveResult } from "./vision.js";

// biome-ignore lint/suspicious/noExplicitAny: generic Model type parameter
export function callingModelHasVision(model: Model<any> | undefined): boolean {
	return !!model && Array.isArray(model.input) && model.input.includes("image");
}

/** Footer indicator for the resolved vision model. Hidden while the tool is inactive or the model cannot be resolved. */
export function footerLabel(active: boolean, resolved: ResolveResult | undefined): string | undefined {
	if (!active || !resolved?.ok) return undefined;
	return `👁 ${formatModelRef({ provider: resolved.model.provider, id: resolved.model.id })}`;
}
