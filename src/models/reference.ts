/**
 * Model references: format `provider/id`, match user input against the available models, list
 * them, and tell whether a model has usable pricing.
 */
import type { Api, Model } from "@earendil-works/pi-ai";

export function formatModelReference(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/** Sort models for user-facing lists: lower `rank` first (default 0), then canonical reference order. */
export function compareModelsForDisplay(a: Model<Api>, b: Model<Api>): number {
	const rankDiff = (a.rank ?? 0) - (b.rank ?? 0);
	if (rankDiff !== 0) return rankDiff;
	return formatModelReference(a).localeCompare(formatModelReference(b));
}

/**
 * Pi fills omitted custom-model pricing with zero rates. An all-zero table therefore
 * means "price unavailable", not reliably "free".
 */
export function hasKnownModelPricing(model: Model<Api> | undefined): boolean {
	if (!model?.cost) return false;
	const rates = [model.cost, ...(model.cost.tiers ?? [])];
	return rates.some((rate) => rate.input > 0 || rate.output > 0 || rate.cacheRead > 0 || rate.cacheWrite > 0);
}

export function findExactModelReferenceMatch(
	modelReference: string,
	availableModels: Model<Api>[],
): { match?: Model<Api>; ambiguous: boolean } {
	const trimmedReference = modelReference.trim();
	if (!trimmedReference) {
		return { ambiguous: false };
	}

	const normalizedReference = trimmedReference.toLowerCase();

	const canonicalMatches = availableModels.filter(
		(model) => `${model.provider}/${model.id}`.toLowerCase() === normalizedReference,
	);
	if (canonicalMatches.length === 1) {
		return { match: canonicalMatches[0], ambiguous: false };
	}
	if (canonicalMatches.length > 1) {
		return { ambiguous: true };
	}

	const slashIndex = trimmedReference.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmedReference.substring(0, slashIndex).trim();
		const modelId = trimmedReference.substring(slashIndex + 1).trim();
		if (provider && modelId) {
			const providerMatches = availableModels.filter(
				(model) =>
					model.provider.toLowerCase() === provider.toLowerCase() &&
					model.id.toLowerCase() === modelId.toLowerCase(),
			);
			if (providerMatches.length === 1) {
				return { match: providerMatches[0], ambiguous: false };
			}
			if (providerMatches.length > 1) {
				return { ambiguous: true };
			}
		}
	}

	const idMatches = availableModels.filter((model) => model.id.toLowerCase() === normalizedReference);
	if (idMatches.length === 1) {
		return { match: idMatches[0], ambiguous: false };
	}

	return { ambiguous: idMatches.length > 1 };
}

export function findModelReferenceMatch(
	modelReference: string,
	availableModels: Model<Api>[],
): { match?: Model<Api>; ambiguous: boolean } {
	const exactMatch = findExactModelReferenceMatch(modelReference, availableModels);
	if (exactMatch.match || exactMatch.ambiguous) {
		return exactMatch;
	}

	const normalizedReference = modelReference.trim().toLowerCase();
	if (!normalizedReference) {
		return { ambiguous: false };
	}

	const substringMatches = availableModels.filter((model) =>
		formatModelReference(model).toLowerCase().includes(normalizedReference),
	);
	if (substringMatches.length === 1) {
		return { match: substringMatches[0], ambiguous: false };
	}
	if (substringMatches.length > 1) {
		const lowestRank = Math.min(...substringMatches.map((model) => model.rank ?? 0));
		const bestRanked = substringMatches.filter((model) => (model.rank ?? 0) === lowestRank);
		if (bestRanked.length === 1) {
			return { match: bestRanked[0], ambiguous: false };
		}
	}

	return { ambiguous: substringMatches.length > 1 };
}

export function formatModelList(
	models: Model<Api>[],
	currentModel: Model<Api> | undefined,
	limit: number = 20,
): string {
	const refs = models
		.slice()
		.sort(compareModelsForDisplay)
		.map((model) => {
			const ref = formatModelReference(model);
			const label = model.label?.trim() ? ` [${model.label.trim()}]` : "";
			const marker =
				currentModel && currentModel.provider === model.provider && currentModel.id === model.id
					? " (current)"
					: "";
			return `- \`${ref}\`${label}${marker}`;
		});

	if (refs.length <= limit) {
		return refs.join("\n");
	}

	return `${refs.slice(0, limit).join("\n")}\n- ... and ${refs.length - limit} more`;
}
