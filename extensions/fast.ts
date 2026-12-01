export type FastPreference = boolean | "ultrafast";
export type FastServiceTier = "priority" | "ultrafast";

const ALL_TIERS: readonly FastServiceTier[] = ["priority", "ultrafast"];

/**
 * The global speed preference, and the service tiers each model's providers.dev entry offers (its `service_tier`
 * control): Fast sends `priority` and Ultra Fast `ultrafast`, each only to a model whose entry offers it.
 */
export class FastModeController {
	private tiersByModel = new Map<string, readonly FastServiceTier[]>();
	/** The offered tiers providers.dev publishes no price for, by model. */
	private unpricedByModel = new Map<string, readonly FastServiceTier[]>();

	constructor(private preference: FastPreference) {}

	getPreference(): FastPreference {
		return this.preference;
	}

	setPreference(preference: FastPreference): void {
		this.preference = preference;
	}

	/** The tiers each registered model's entry offers (`PiProviderModel.serviceTiers`); a model with none: no tier. */
	setServiceTiers(
		models: Iterable<{
			id: string;
			serviceTiers?: readonly FastServiceTier[];
			tierCosts?: Partial<Record<FastServiceTier, unknown>>;
		}>,
	): void {
		this.tiersByModel = new Map();
		this.unpricedByModel = new Map();
		for (const model of models) {
			const id = model.id.trim();
			if (!id || !model.serviceTiers || model.serviceTiers.length === 0) continue;
			this.tiersByModel.set(id, [...model.serviceTiers]);
			const unpriced = model.serviceTiers.filter((tier) => model.tierCosts?.[tier] === null);
			if (unpriced.length > 0) this.unpricedByModel.set(id, unpriced);
		}
	}

	/** The tier is offered for the model and providers.dev publishes no price for it: Pi counts it at 0, unknown. */
	isTierPriceUnknown(modelId: string, tier: FastServiceTier): boolean {
		return this.unpricedByModel.get(modelId.trim())?.includes(tier) === true;
	}

	/** Models that offer both tiers, by id (tests and callers that know no more). */
	setSupportedModelIds(modelIds: Iterable<string>): void {
		this.setServiceTiers(Array.from(modelIds, (id) => ({ id, serviceTiers: ALL_TIERS })));
	}

	isEnabled(): boolean {
		return this.preference !== false;
	}

	/** The model offers a tier Fast or Ultra Fast sends. */
	isModelSupported(modelId: string): boolean {
		return this.tiersByModel.has(modelId.trim());
	}

	/** The tier the preference names, where the model offers it; else none is sent. */
	getServiceTierFor(modelId: string): FastServiceTier | undefined {
		if (!this.isEnabled()) return undefined;
		const tier: FastServiceTier = this.preference === "ultrafast" ? "ultrafast" : "priority";
		return this.tiersByModel.get(modelId.trim())?.includes(tier) ? tier : undefined;
	}
}
