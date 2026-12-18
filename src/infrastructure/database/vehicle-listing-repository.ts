import { listingSources } from "@/infrastructure/marketplaces/source-registry";
import "server-only";

import { createHash } from "node:crypto";
import { unstable_cache } from "next/cache";
import { cache } from "react";
import type {
  AnalysisConfidence,
  BodyStyle,
  Drivetrain,
  FuelType,
  InsuranceProfileInput,
  ListingStatus,
  ScoreFactor,
  ServiceHistoryStatus,
  TransmissionType,
  VehicleSpecification,
} from "@/domain/vehicle";
import {
  buildVehicleInsightBenchmarks,
  estimateOwnershipCost,
  generateVehicleInsights,
} from "@/domain/vehicle";
import { resolveBrandAlias } from "@/domain/vehicle/taxonomy/brand-search";
import type {
  AvailableVehicleFilters,
  SearchFilters,
  SearchSort,
  VehiclePageSize,
  VehicleSearchOptions,
  VehicleSearchResult,
} from "@/features/search/types";
import { Prisma } from "@/generated/prisma/client";
import { getPreparedCatalogFilters } from "./catalog-facet-repository";
import { initializeDatabase, prisma } from "./prisma";
import { freshListingWhere } from "./listing-freshness";
import { getReliabilityAssessmentForVehicle } from "./reliability-repository";

const storedListingSelect = {
  id: true,
  vehicleId: true,
  provider: true,
  externalId: true,
  title: true,
  listingUrl: true,
  firstSeenAt: true,
  lastSeenAt: true,
  sellerName: true,
  sellerType: true,
  status: true,
  priceAmount: true,
  previousPriceAmount: true,
  monthlyCostAmount: true,
  municipality: true,
  latitude: true,
  longitude: true,
  description: true,
  mileageKm: true,
  mileageKnown: true,
  serviceHistory: true,
  ownerCount: true,
  publishedAt: true,
  synchronizedAt: true,
  vehicle: {
    select: {
      id: true,
      make: true,
      model: true,
      variant: true,
      modelYear: true,
      registrationYear: true,
      bodyStyle: true,
      fuelType: true,
      transmission: true,
      drivetrain: true,
      horsepower: true,
      engineDescription: true,
      generation: true,
      engineDisplacement: true,
      fuelConsumption: true,
      registrationNumber: true,
      vin: true,
      firstRegistration: true,
      listings: {
        where: { status: "active" },
        select: {
          id: true,
          provider: true,
          listingUrl: true,
          title: true,
        },
        orderBy: [{ synchronizedAt: "desc" as const }, { id: "asc" as const }],
      },
    },
  },
  images: {
    select: { url: true, alt: true, position: true },
    orderBy: { position: "asc" as const },
  },
  equipment: {
    select: { label: true },
  },
  analysis: {
    select: {
      marketValueAmount: true,
      marketValueMinimum: true,
      marketValueMaximum: true,
      comparableCount: true,
      comparablePrices: true,
      valuationConfidenceScore: true,
      valuationConfidenceLabel: true,
      comparableInsights: true,
      confidence: true,
      confidenceRank: true,
      dealScore: true,
      dealScoreFactors: true,
      buyConfidenceScore: true,
      buyConfidenceFactors: true,
      annualOwnershipCost: true,
      ownershipCostItems: true,
      methodologyVersion: true,
      scoringVersion: true,
      calculatedAt: true,
    },
  },
} satisfies Prisma.ListingRecordSelect;

/**
 * What a result card actually draws.
 *
 * The grid was selecting — and serialising to the browser — the shape built for
 * the detail page: every equipment line, every image, the comparable-price
 * array, both factor lists and the ownership-cost breakdown, thirty-five times
 * over. Measured on the running page that was 585 KB of HTML for one screen of
 * results, of which 199 KB was payload for fields no card renders.
 *
 * A card needs a small browsable gallery, the identity, the price, the seller,
 * and two score values. The detail page keeps `storedListingSelect` and the
 * full shape.
 */
const cardListingSelect = {
  id: true,
  vehicleId: true,
  provider: true,
  externalId: true,
  title: true,
  listingUrl: true,
  firstSeenAt: true,
  lastSeenAt: true,
  sellerName: true,
  sellerType: true,
  status: true,
  priceAmount: true,
  previousPriceAmount: true,
  monthlyCostAmount: true,
  municipality: true,
  latitude: true,
  longitude: true,
  mileageKm: true,
  mileageKnown: true,
  serviceHistory: true,
  ownerCount: true,
  publishedAt: true,
  synchronizedAt: true,
  vehicle: {
    select: {
      id: true,
      make: true,
      model: true,
      variant: true,
      modelYear: true,
      registrationYear: true,
      bodyStyle: true,
      fuelType: true,
      transmission: true,
      drivetrain: true,
      horsepower: true,
      engineDisplacement: true,
      fuelConsumption: true,
    },
  },
  // Enough photos to inspect a car from the results page without restoring the
  // unbounded detail-page payload for every card in a forty-result grid.
  images: {
    select: { url: true, alt: true, position: true },
    orderBy: { position: "asc" as const },
    take: 8,
  },
  analysis: {
    select: {
      marketValueAmount: true,
      marketValueMinimum: true,
      marketValueMaximum: true,
      comparableCount: true,
      confidence: true,
      confidenceRank: true,
      valuationConfidenceScore: true,
      valuationConfidenceLabel: true,
      dealScore: true,
      // Kept because the results page sorts on it client-side; the factor
      // lists behind both scores are detail-page material.
      buyConfidenceScore: true,
      annualOwnershipCost: true,
      methodologyVersion: true,
      scoringVersion: true,
      calculatedAt: true,
    },
  },
} satisfies Prisma.ListingRecordSelect;

/**
 * The detail page pulls up to 50 other listings of the same make/model purely
 * to compute two medians — annual mileage and annual ownership cost — for the
 * "vs the sample" insights. Those need identity, price, powertrain and mileage
 * and nothing else, so this select drops the images, equipment, the sibling
 * `listings` relation and the whole stored-analysis row that
 * `storedListingSelect` was dragging along 50 times over.
 */
const comparableListingSelect = {
  id: true,
  vehicleId: true,
  provider: true,
  externalId: true,
  listingUrl: true,
  firstSeenAt: true,
  lastSeenAt: true,
  sellerName: true,
  sellerType: true,
  status: true,
  priceAmount: true,
  previousPriceAmount: true,
  monthlyCostAmount: true,
  municipality: true,
  latitude: true,
  longitude: true,
  mileageKm: true,
  mileageKnown: true,
  serviceHistory: true,
  ownerCount: true,
  publishedAt: true,
  synchronizedAt: true,
  vehicle: {
    select: {
      id: true,
      make: true,
      model: true,
      variant: true,
      modelYear: true,
      registrationYear: true,
      bodyStyle: true,
      fuelType: true,
      transmission: true,
      drivetrain: true,
      horsepower: true,
      engineDisplacement: true,
      fuelConsumption: true,
    },
  },
} satisfies Prisma.ListingRecordSelect;

type CardListing = Prisma.ListingRecordGetPayload<{
  select: typeof cardListingSelect;
}>;

type ComparableListing = Prisma.ListingRecordGetPayload<{
  select: typeof comparableListingSelect;
}>;

type StoredListing = Prisma.ListingRecordGetPayload<{
  select: typeof storedListingSelect;
}>;

const bodyStyles = new Set<BodyStyle>([
  "convertible",
  "coupe",
  "estate",
  "hatchback",
  "minivan",
  "pickup",
  "sedan",
  "suv",
  "van",
  "other",
]);
const fuelTypes = new Set<FuelType>([
  "diesel",
  "electric",
  "ethanol",
  "hydrogen",
  "petrol",
  "plug_in_hybrid",
  "self_charging_hybrid",
  "other",
]);
const transmissions = new Set<TransmissionType>(["automatic", "manual", "other"]);
const drivetrains = new Set<Drivetrain>([
  "all_wheel_drive",
  "front_wheel_drive",
  "rear_wheel_drive",
  "other",
]);
const serviceHistories = new Set<ServiceHistoryStatus>([
  "complete",
  "partial",
  "missing",
  "unknown",
]);
const analysisConfidences = new Set<AnalysisConfidence>([
  "unrated",
  "low",
  "medium",
  "high",
]);
const listingStatuses = new Set<ListingStatus>([
  "active",
  "reserved",
  "sold",
  "removed",
]);

function enumValue<T extends string>(
  value: string | null,
  values: Set<T>,
  fallback: T,
) {
  return value && values.has(value as T) ? (value as T) : fallback;
}

function roundedThousands(value: number) {
  return Math.max(1_000, Math.round(value / 1_000) * 1_000);
}

function createStoredAnalysis(
  result: StoredListing | CardListing | ComparableListing,
  specification: VehicleSpecification,
  itemised: boolean,
  insuranceProfile: InsuranceProfileInput | undefined,
): VehicleSearchResult["analysis"] {
  // The comparable select omits the analysis row entirely; it reads as absent
  // here, exactly like the card select's missing JSON columns.
  const stored = result.mileageKnown ? (result as Partial<StoredListing>).analysis : undefined;
  // The card select omits the three JSON columns behind the scores; they read
  // as absent rather than as a separate branch.
  const narrow = (stored ?? {}) as Partial<
    NonNullable<StoredListing["analysis"]>
  >;
  const askingPrice = result.priceAmount;
  const confidence = enumValue(
    stored?.confidence ?? null,
    analysisConfidences,
    "low",
  );
  const comparableCount = stored?.comparableCount ?? 0;

  return {
    vehicleId: result.vehicleId,
    listingId: result.id,
    methodologyVersion: stored?.methodologyVersion ?? "stored-neutral-1.0",
    scoringVersion: stored?.scoringVersion ?? "legacy",
    calculatedAt: (
      stored?.calculatedAt ?? result.synchronizedAt
    ).toISOString(),
    marketValue: {
      value: {
        amount: stored?.marketValueAmount ?? askingPrice,
        currency: "SEK",
      },
      range: {
        minimum: {
          amount:
            stored?.marketValueMinimum ??
            roundedThousands(askingPrice * 0.9),
          currency: "SEK",
        },
        maximum: {
          amount:
            stored?.marketValueMaximum ??
            roundedThousands(askingPrice * 1.1),
          currency: "SEK",
        },
      },
      confidence,
      comparableListingCount: comparableCount,
      comparablePrices: narrow.comparablePrices ?? [],
      comparables: Array.isArray(narrow.comparableInsights)
        ? (narrow.comparableInsights as unknown as VehicleSearchResult["analysis"]["marketValue"]["comparables"])
        : [],
      valuationConfidence:
        typeof narrow.valuationConfidenceScore === "number" &&
        typeof narrow.valuationConfidenceLabel === "string" &&
        ["very_low", "low", "medium", "high", "very_high"].includes(
          narrow.valuationConfidenceLabel,
        )
          ? {
              score: narrow.valuationConfidenceScore,
              label: narrow.valuationConfidenceLabel as NonNullable<
                VehicleSearchResult["analysis"]["marketValue"]["valuationConfidence"]
              >["label"],
            }
          : undefined,
      explanation:
        comparableCount >= 3
          ? `Medianpris från ${comparableCount} jämförbara aktiva annonser.`
          : "För få jämförbara annonser; värderingen visas neutralt.",
    },
    // Ownership cost depends only on this one car's own price, age and
    // powertrain — never on other listings — so it is computed live here for
    // both the card and the detail page (one formula, no drift), and read from
    // no stored column. The card gets the total plus the insurance line only
    // (for its risk-signal dot) — the full itemised breakdown is built solely
    // for the caller that will render it.
    ownershipCost: (() => {
      const full = estimateOwnershipCost(
        specification,
        askingPrice,
        result.vehicle.modelYear,
        result.vehicle.make,
        undefined,
        insuranceProfile,
      );
      if (itemised) return full;
      const insuranceItem = full.items.find((item) => item.category === "insurance");
      return { ...full, items: insuranceItem ? [insuranceItem] : [], assumptions: [] };
    })(),
    dealScore: {
      kind: "deal",
      // `null` = unrated (no comparable value, or the price was quarantined).
      // Never coerced to a number — the UI must show "not rated", not 50.
      value: narrow.valuationConfidenceScore != null && narrow.valuationConfidenceScore < 50 ? null : stored?.dealScore ?? null,
      confidence,
      summary:
        stored?.dealScore == null
          ? "Priset kunde inte bedömas mot marknaden."
          : comparableCount >= 3
            ? "Helhetsvärde för priset, bilen och annonsens underlag."
            : "För få jämförbara annonser för en säker prisbedömning.",
      factors: (narrow.dealScoreFactors as ScoreFactor[] | undefined) ?? [],
    },
    buyConfidenceScore: {
      kind: "buy_confidence",
      value: stored?.buyConfidenceScore ?? 50,
      confidence,
      summary: "Sparad bedömning baserad på tillgänglig annonsdata.",
      factors:
        (narrow.buyConfidenceFactors as ScoreFactor[] | undefined) ?? [],
    },
    insights: [],
  };
}

/**
 * Accepts either shape. The card select omits the fields only the detail page
 * draws, so everything it leaves out reads as absent here rather than as a
 * different code path — one mapper, two payload widths.
 */
function mapStoredListing(
  record: StoredListing | CardListing | ComparableListing,
  {
    itemisedOwnershipCost = true,
    insuranceProfile,
  }: { itemisedOwnershipCost?: boolean; insuranceProfile?: InsuranceProfileInput } = {},
): VehicleSearchResult {
  const detail = record as Partial<StoredListing>;
  const detailVehicle = record.vehicle as Partial<StoredListing["vehicle"]>;
  const bodyStyle = enumValue(record.vehicle.bodyStyle, bodyStyles, "other");
  const fuelType = enumValue(record.vehicle.fuelType, fuelTypes, "other");
  const transmission = enumValue(
    record.vehicle.transmission,
    transmissions,
    "other",
  );
  const specification: VehicleSpecification = {
    bodyStyle,
    powertrain: {
      fuelType,
      transmission,
      drivetrain: record.vehicle.drivetrain
        ? enumValue(record.vehicle.drivetrain, drivetrains, "other")
        : undefined,
      powerHp: record.vehicle.horsepower ?? undefined,
      engineDisplacementCc: record.vehicle.engineDisplacement ?? undefined,
      engineDescription: detailVehicle.engineDescription ?? undefined,
      fuelConsumption: record.vehicle.fuelConsumption ?? undefined,
    },
  };

  return {
    vehicle: {
      id: record.vehicle.id,
      identity: {
        make: record.vehicle.make,
        model: record.vehicle.model,
        variant: record.vehicle.variant ?? undefined,
        modelYear: record.vehicle.modelYear,
        registrationYear: record.vehicle.registrationYear ?? undefined,
      },
      specification,
      registrationNumber: detailVehicle.registrationNumber ?? undefined,
      vin: detailVehicle.vin ?? undefined,
      firstRegistrationDate: detailVehicle.firstRegistration
        ?.toISOString()
        .slice(0, 10),
    },
    listing: {
      id: record.id,
      vehicleId: record.vehicleId,
      source: {
        provider: record.provider,
        type: "marketplace",
        externalId: record.externalId,
        url: record.listingUrl,
        firstSeenAt: record.firstSeenAt.toISOString(),
        lastSeenAt: record.lastSeenAt.toISOString(),
        synchronizedAt: record.synchronizedAt.toISOString(),
      },
      seller: {
        type: record.sellerType === "private" ? "private" : "dealer",
        name: record.sellerName ?? undefined,
      },
      price: {
        askingPrice: { amount: record.priceAmount, currency: "SEK" },
        previousAskingPrice: record.previousPriceAmount
          ? { amount: record.previousPriceAmount, currency: "SEK" }
          : undefined,
        monthlyCost: record.monthlyCostAmount
          ? { amount: record.monthlyCostAmount, currency: "SEK" }
          : undefined,
      },
      location: {
        municipality: record.municipality,
        countryCode: "SE",
        latitude: record.latitude ?? undefined,
        longitude: record.longitude ?? undefined,
      },
      status: enumValue(record.status, listingStatuses, "active"),
      title: detail.title ?? `${record.vehicle.make} ${record.vehicle.model} ${record.vehicle.variant ?? ""}`.trim(),
      description: detail.description ?? undefined,
      mileageKm: record.mileageKm,
      mileageKnown: record.mileageKnown,
      serviceHistory: enumValue(
        record.serviceHistory,
        serviceHistories,
        "unknown",
      ),
      ownerCount: record.ownerCount ?? undefined,
      equipment: detail.equipment?.map(({ label }) => label) ?? [],
      images: (detail.images ?? []).map((image) => ({
        url: image.url,
        alt: image.alt ?? undefined,
        position: image.position,
      })),
      publishedAt: record.publishedAt?.toISOString(),
      observedAt: record.synchronizedAt.toISOString(),
    },
    analysis: createStoredAnalysis(record, specification, itemisedOwnershipCost, insuranceProfile),
    relatedSourceListings: detailVehicle.listings
      ?.filter(
        (listing) =>
          listing.id !== record.id &&
          listing.provider in listingSources && listing.provider !== record.provider,
      )
      .map((listing) => ({
        id: listing.id,
        provider: listing.provider,
        url: listing.listingUrl,
        title: listing.title ?? undefined,
      })),
  };
}

export interface VehicleListingCatalog {
  listings: readonly VehicleSearchResult[];
  lastSynchronizedAt?: string;
  availableFilters: AvailableVehicleFilters;
  pagination: {
    page: number;
    pageSize: VehiclePageSize;
    totalListings: number;
    totalPages: number;
  };
}

function postedWithinCutoff(value: "today" | "week" | "month"): Date {
  const dayInMs = 24 * 60 * 60 * 1000;
  switch (value) {
    case "today":
      return new Date(Date.now() - dayInMs);
    case "week":
      return new Date(Date.now() - 7 * dayInMs);
    case "month":
      return new Date(Date.now() - 30 * dayInMs);
  }
}

function buildListingWhere(
  filters: SearchFilters,
): Prisma.ListingRecordWhereInput {
  const priceFilter: Prisma.IntFilter = {};
  if (filters.minPrice !== null) priceFilter.gte = filters.minPrice;
  if (filters.maxPrice !== null) priceFilter.lte = filters.maxPrice;

  const vehicleFilter: Prisma.VehicleRecordWhereInput = {};
  if (filters.brands.length > 0) {
    // A brand chip may arrive as "VW" or a typo ("WV") from a typed URL, the
    // API, or the Analyst; stored makes are canonical, so resolve first.
    vehicleFilter.make = {
      in: [...new Set(filters.brands.map((brand) => resolveBrandAlias(brand) ?? brand))],
    };
  }
  if (filters.models.length > 0)
    vehicleFilter.model = { in: [...filters.models] };
  if (filters.fuelType) vehicleFilter.fuelType = filters.fuelType;
  if (filters.transmission)
    vehicleFilter.transmission = filters.transmission;
  if (filters.minYear !== null || filters.maxYear !== null) {
    vehicleFilter.modelYear = {
      ...(filters.minYear !== null ? { gte: filters.minYear } : {}),
      ...(filters.maxYear !== null ? { lte: filters.maxYear } : {}),
    };
  }
  if (filters.bodyStyle) vehicleFilter.bodyStyle = filters.bodyStyle;
  // Admin-only lookup (the page that calls this clears licensePlate for
  // anyone else first). A minimum length keeps a stray short value from
  // effectively unfiltering the whole table.
  const plate = filters.licensePlate.trim();
  if (plate.length >= 2) vehicleFilter.registrationNumber = { contains: plate, mode: "insensitive" };

  const queryTokens = filters.query.trim().split(/\s+/).filter(Boolean);

  // Every token is answered by the listing's own `searchText`, which already
  // holds make, model, variant and seller lowercased. The previous shape — an
  // OR across the vehicle relation per token — made Prisma join VehicleRecord
  // three times per token and stranded the predicates on separate join
  // aliases, so the trigram indexes could not be used and Postgres scanned the
  // whole catalogue. Lowercasing the token lets this stay a plain `contains`
  // (LIKE) rather than `mode: "insensitive"` (ILIKE), which is what the GIN
  // trigram index on the column is built for.
  // A token that reads as a brand alias or a near-miss typo ("vw", "wv",
  // "mercedez") also matches the canonical brand text `searchText` actually
  // holds ("volkswagen", "mercedes-benz"). The OR only widens a token's reach;
  // an unrelated word just resolves to null and stays a plain contains.
  const andConditions: Prisma.ListingRecordWhereInput[] = queryTokens.map((rawToken) => {
    const token = rawToken.toLowerCase();
    const canonicalBrand = resolveBrandAlias(token);
    const canonical = canonicalBrand?.toLowerCase();
    return canonical && canonical !== token
      ? { OR: [{ searchText: { contains: token } }, { searchText: { contains: canonical } }] }
      : { searchText: { contains: token } };
  });

  if (filters.postedWithin) {
    const cutoff = postedWithinCutoff(filters.postedWithin);
    // `listedAt` already resolves publish-date-less ads to their first-seen
    // instant, so this is a single comparison instead of an OR.
    andConditions.push({ listedAt: { gte: cutoff } });
  }

  // Bounding box, not an exact circle: cheap on plain lat/lng columns (no
  // PostGIS extension, no dedicated index) and close enough at the radii this
  // filter is meant for. `distanceAway` on the card already shows the exact
  // distance, so a corner-of-the-box listing a little outside the true circle
  // is a minor and visible discrepancy, not a silent bug.
  const KM_PER_DEGREE_LATITUDE = 111;
  if (
    filters.maxDistanceKm !== null &&
    filters.originLatitude !== null &&
    filters.originLongitude !== null
  ) {
    const latitudeDelta = filters.maxDistanceKm / KM_PER_DEGREE_LATITUDE;
    const kmPerDegreeLongitude =
      KM_PER_DEGREE_LATITUDE * Math.cos((filters.originLatitude * Math.PI) / 180);
    const longitudeDelta =
      filters.maxDistanceKm / Math.max(kmPerDegreeLongitude, 1);
    andConditions.push({
      latitude: {
        gte: filters.originLatitude - latitudeDelta,
        lte: filters.originLatitude + latitudeDelta,
      },
      longitude: {
        gte: filters.originLongitude - longitudeDelta,
        lte: filters.originLongitude + longitudeDelta,
      },
    });
  }

  return {
    status: "active",
    // One card per physical vehicle. Skipped when the user has narrowed to
    // specific sources — then they want every listing from those sources, and
    // the representative (which may belong to a source they filtered out)
    // would hide real matches.
    ...(filters.sources.length > 0
      ? { provider: { in: filters.sources.filter((source) => source in listingSources) } }
      : { isVehicleRepresentative: true }),
    ...(filters.sellerType ? { sellerType: filters.sellerType } : {}),
    ...(Object.keys(priceFilter).length > 0
      ? { priceAmount: priceFilter }
      : {}),
    ...(filters.minMileageMil !== null || filters.maxMileageMil !== null
      ? {
          mileageKm: {
            ...(filters.minMileageMil !== null
              ? { gte: filters.minMileageMil * 10 }
              : {}),
            ...(filters.maxMileageMil !== null
              ? { lte: filters.maxMileageMil * 10 }
              : {}),
          },
          mileageKnown: true,
        }
      : {}),
    ...(Object.keys(vehicleFilter).length > 0
      ? { vehicle: { is: vehicleFilter } }
      : {}),
    AND: [freshListingWhere(), ...andConditions],
  };
}

function listingOrder(
  sort: SearchSort,
): Prisma.ListingRecordOrderByWithRelationInput[] {
  switch (sort) {
    case "price_asc":
      return [{ priceAmount: "asc" }, { id: "asc" }];
    case "price_desc":
      return [{ priceAmount: "desc" }, { id: "asc" }];
    case "newest":
      // `listedAt` = source publish time, or first-seen when the source gives
      // none. Ordering on `publishedAt` alone sent every publish-date-less ad
      // (Hedin) to the top on a DESC sort's NULLs-first rule.
      return [{ listedAt: "desc" }, { id: "asc" }];
    default:
      // Score sorts are handled by `findScoreSortedListingIds`: driving the
      // query from the compact analysis indexes avoids a full hash join and
      // sort across both large tables.
      return [{ id: "asc" }];
  }
}

type ScoreSort = Extract<
  SearchSort,
  "deal_score" | "market_discount" | "buy_confidence"
>;

function isScoreSort(sort: SearchSort): sort is ScoreSort {
  return sort === "deal_score" || sort === "market_discount" || sort === "buy_confidence";
}

function scoreSortDefinition(sort: ScoreSort): {
  rated: Prisma.ListingAnalysisRecordWhereInput;
  unrated: Prisma.ListingRecordWhereInput;
  orderBy: Prisma.ListingAnalysisRecordOrderByWithRelationInput[];
} {
  switch (sort) {
    case "market_discount":
      return {
        rated: {
          marketDiscountBps: { not: null },
          valuationConfidenceScore: { not: null },
        },
        unrated: {
          OR: [
            { analysis: { is: null } },
            { analysis: { is: { marketDiscountBps: null } } },
            { analysis: { is: { valuationConfidenceScore: null } } },
          ],
        },
        orderBy: [
          { marketDiscountBps: "desc" },
          { valuationConfidenceScore: "desc" },
          { listingId: "asc" },
        ],
      };
    case "buy_confidence":
      return {
        rated: {},
        unrated: { analysis: { is: null } },
        orderBy: [{ buyConfidenceScore: "desc" }, { listingId: "asc" }],
      };
    case "deal_score":
      return {
        rated: { dealScore: { not: null } },
        unrated: {
          OR: [
            { analysis: { is: null } },
            { analysis: { is: { dealScore: null } } },
          ],
        },
        orderBy: [
          { confidenceRank: "desc" },
          { dealScore: "desc" },
          { listingId: "asc" },
        ],
      };
  }
}

async function findScoreSortedListingIds(
  sort: ScoreSort,
  where: Prisma.ListingRecordWhereInput,
  skip: number,
  take: number,
): Promise<string[]> {
  const definition = scoreSortDefinition(sort);
  const ratedWhere: Prisma.ListingAnalysisRecordWhereInput = {
    ...definition.rated,
    listing: { is: where },
  };
  const rated = await prisma.listingAnalysisRecord.findMany({
    where: ratedWhere,
    select: { listingId: true },
    orderBy: definition.orderBy,
    skip,
    take,
  });
  if (rated.length === take) return rated.map(({ listingId }) => listingId);

  // Unrated entries belong after every rated result. This branch is normally
  // reached only on the final page or for a very narrow filter, so the extra
  // count never sits on the hot path for the broad catalogue.
  const ratedCount = await prisma.listingAnalysisRecord.count({ where: ratedWhere });
  const fallback = await prisma.listingRecord.findMany({
    where: { AND: [where, definition.unrated] },
    select: { id: true },
    orderBy: { id: "asc" },
    skip: Math.max(0, skip - ratedCount),
    take: take - rated.length,
  });
  return [
    ...rated.map(({ listingId }) => listingId),
    ...fallback.map(({ id }) => id),
  ];
}

async function findCatalogRecords(
  sort: SearchSort,
  where: Prisma.ListingRecordWhereInput,
  skip: number,
  take: number,
): Promise<CardListing[]> {
  if (!isScoreSort(sort)) {
    return prisma.listingRecord.findMany({
      where,
      select: cardListingSelect,
      orderBy: listingOrder(sort),
      skip,
      take,
    });
  }

  const orderedIds = await findScoreSortedListingIds(sort, where, skip, take);
  if (orderedIds.length === 0) return [];
  const records = await prisma.listingRecord.findMany({
    where: { id: { in: orderedIds } },
    select: cardListingSelect,
  });
  const byId = new Map(records.map((record) => [record.id, record]));
  return orderedIds.flatMap((id) => {
    const record = byId.get(id);
    return record ? [record] : [];
  });
}

/**
 * Invalidated by every synchronization writer so a manual "Update listings"
 * reflects immediately; between writes the catalogue does not move, so the
 * result-count query — the slowest part of a search on a broad filter — is
 * served from cache instead of re-run on every pagination click.
 */
export const catalogCountCacheTag = "listing-catalog-count";

function countActiveListings(
  where: Prisma.ListingRecordWhereInput,
  revision: string,
): Promise<number> {
  // `where` can hold Date instances (the "posted within" cutoff), so it is not
  // round-tripped through the cache — the closure keeps the real object and the
  // key is a hash of its JSON form, which is stable for a given filter set.
  const key = createHash("sha1")
    .update(JSON.stringify(where))
    .digest("hex");
  return unstable_cache(
    () => prisma.listingRecord.count({ where }),
    ["listing-record-count-v2-freshness", key, revision],
    { revalidate: 900, tags: [catalogCountCacheTag] },
  )();
}

async function getActiveVehicleListingsUncached(
  options: VehicleSearchOptions,
  revision: string,
): Promise<VehicleListingCatalog> {
  await initializeDatabase();
  const where = buildListingWhere(options.filters);
  const pageSize = options.pageSize;
  // The count only clamps the page, and the facets do not depend on it at all,
  // so all three go out together and the page is clamped once they are back.
  // Awaiting the count first put its latency in front of every search — worst
  // on the queries where the count is slowest.
  const requestedPage = Math.max(1, Math.trunc(options.page));
  const [totalListings, records, preparedCatalog] = await Promise.all([
    countActiveListings(where, revision),
    findCatalogRecords(
      options.sort,
      where,
      (requestedPage - 1) * pageSize,
      pageSize,
    ),
    getPreparedCatalogFilters(options.filters.brands, false, revision),
  ]);
  const totalPages = Math.max(1, Math.ceil(totalListings / pageSize));
  const page = Math.min(requestedPage, totalPages);
  // No insights here. `generateVehicleInsights` runs the full rule set per
  // listing and its output is serialised to the browser for every card — and
  // nothing in the interface renders it. Building the benchmarks it needs
  // meant a pass over the page's listings as well.
  const listings = records.map((record) =>
    mapStoredListing(record, { itemisedOwnershipCost: false }),
  );

  return {
    listings,
    lastSynchronizedAt: preparedCatalog.lastSynchronizedAt,
    availableFilters: preparedCatalog.filters,
    pagination: {
      page,
      pageSize,
      totalListings,
      totalPages,
    },
  };
}

export function getActiveVehicleListings(
  options: VehicleSearchOptions,
  revision = "",
): Promise<VehicleListingCatalog> {
  const key = createHash("sha1")
    .update(JSON.stringify(options))
    .digest("hex");
  return unstable_cache(
    () => getActiveVehicleListingsUncached(options, revision),
    // The completed sweep is visible in Postgres before Next finishes flushing
    // queued tag invalidations. Its revision also versions the cache key.
    ["vehicle-listing-catalog-v3-active-providers", key, revision],
    // Search results are public and change only when a synchronization writer
    // invalidates this tag. The short TTL also bounds staleness if an external
    // database writer bypasses that application path.
    { revalidate: 60, tags: [catalogCountCacheTag] },
  )();
}

/** Just enough of a listing to title a page; deliberately avoids the
 *  comparables and analysis work that `getListingById` does. */
export interface ListingSummary {
  make: string;
  model: string;
  variant?: string;
  modelYear: number;
  mileageKm: number;
  priceAmount: number;
  municipality: string;
  /** First gallery image — the social/link-preview thumbnail. */
  imageUrl?: string;
}

// `cache()` dedupes within one server render: the vehicle page's
// `generateMetadata` and the page body both call these for the same id, and
// without this that is two round trips for one screen.
export const getListingSummaryById = cache(_getListingSummaryById);
export const getListingById = cache(_getListingById);

async function _getListingSummaryById(
  listingId: string,
): Promise<ListingSummary | null> {
  await initializeDatabase();
  const record = await prisma.listingRecord.findUnique({
    where: { id: listingId, provider: { in: Object.keys(listingSources) } },
    select: {
      status: true,
      mileageKm: true,
      priceAmount: true,
      municipality: true,
      images: {
        select: { url: true },
        orderBy: { position: "asc" },
        take: 1,
      },
      vehicle: {
        select: { make: true, model: true, variant: true, modelYear: true },
      },
    },
  });
  if (!record || record.status !== "active") return null;

  return {
    make: record.vehicle.make,
    model: record.vehicle.model,
    variant: record.vehicle.variant ?? undefined,
    modelYear: record.vehicle.modelYear,
    mileageKm: record.mileageKm,
    priceAmount: record.priceAmount,
    municipality: record.municipality,
    imageUrl: record.images[0]?.url,
  };
}

async function _getListingById(
  listingId: string,
  insuranceProfile?: InsuranceProfileInput,
): Promise<VehicleSearchResult | null> {
  await initializeDatabase();
  const record = await prisma.listingRecord.findUnique({
    where: { id: listingId, provider: { in: Object.keys(listingSources) } },
    select: storedListingSelect,
  });
  if (!record || record.status !== "active") return null;

  // Personalization only applies to the car being viewed — the comparables
  // fetched below feed benchmark statistics, not a displayed ownership cost,
  // so they stay on the universal (brand-only) estimate.
  const target = mapStoredListing(record, { insuranceProfile });
  const [comparableRecords, historyRows, reliability] = await Promise.all([
    prisma.listingRecord.findMany({
      where: {
        status: "active",
        provider: { in: Object.keys(listingSources) },
        vehicle: {
          is: { make: record.vehicle.make, model: record.vehicle.model },
        },
      },
      select: comparableListingSelect,
      take: 50,
    }),
    prisma.listingObservation.findMany({
      where: {
        listingId,
        kind: { in: ["first_seen", "price_change"] },
      },
      select: { observedAt: true, priceAmount: true, kind: true },
      orderBy: [{ observedAt: "asc" }, { id: "asc" }],
    }),
    getReliabilityAssessmentForVehicle({
      make: record.vehicle.make,
      model: record.vehicle.model,
      modelYear: record.vehicle.modelYear,
      generation: record.vehicle.generation,
      fuelType: record.vehicle.fuelType,
      transmission: record.vehicle.transmission,
      engineDescription: record.vehicle.engineDescription,
    }),
  ]);
  const comparables = comparableRecords.map((record) => mapStoredListing(record));
  const benchmarkSource = comparables.some(
    (result) => result.listing.id === target.listing.id,
  )
    ? comparables
    : [...comparables, target];
  const benchmarks = buildVehicleInsightBenchmarks(benchmarkSource);
  const priceHistory: NonNullable<VehicleSearchResult["priceHistory"]>[number][] = historyRows.map((row) => ({
    observedAt: row.observedAt.toISOString(),
    priceAmount: row.priceAmount,
    kind: row.kind as "first_seen" | "price_change",
  }));
  const lastHistory = priceHistory.at(-1);
  if (!lastHistory || lastHistory.priceAmount !== record.priceAmount) {
    priceHistory.push({
      observedAt: record.synchronizedAt.toISOString(),
      priceAmount: record.priceAmount,
      kind: "current",
    });
  }

  return {
    ...target,
    priceHistory,
    reliability,
    analysis: {
      ...target.analysis,
      insights: generateVehicleInsights(target, benchmarks),
    },
  };
}

export async function getListingsByIds(
  listingIds: readonly string[],
): Promise<VehicleSearchResult[]> {
  await initializeDatabase();
  if (listingIds.length === 0) return [];

  const records = await prisma.listingRecord.findMany({
    where: { id: { in: [...listingIds] }, status: "active", provider: { in: Object.keys(listingSources) } },
    select: storedListingSelect,
  });
  const baseResults = records.map((record) => mapStoredListing(record));
  const benchmarks = buildVehicleInsightBenchmarks(baseResults);

  // `id: { in: [...] }` doesn't preserve input order, but callers (compare
  // table columns, saved-list ordering) rely on getting results back in the
  // order they asked for.
  const orderById = new Map(listingIds.map((id, index) => [id, index]));
  const results = baseResults.map((result) => ({
    ...result,
    analysis: {
      ...result.analysis,
      insights: generateVehicleInsights(result, benchmarks),
    },
  }));
  results.sort(
    (a, b) =>
      orderById.get(a.listing.id)! - orderById.get(b.listing.id)!,
  );
  return results;
}

export async function getActiveListingCount(): Promise<number> {
  await initializeDatabase();
  return prisma.listingRecord.count({ where: { status: "active", provider: { in: Object.keys(listingSources) } } });
}
