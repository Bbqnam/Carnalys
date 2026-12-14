import type { Locale } from "./copy";
import { formatRelativeListingDate } from "./format";

interface ListingPublicationProps {
  publishedAt?: string;
  firstSeenAt?: string;
  provider?: string;
  locale: Locale;
}

export function ListingPublication({ publishedAt, firstSeenAt, locale }: ListingPublicationProps) {
  const dateTime = publishedAt && Number.isFinite(Date.parse(publishedAt)) ? publishedAt : firstSeenAt;
  if (!dateTime || !Number.isFinite(Date.parse(dateTime))) return null;

  return (
    <time dateTime={dateTime} suppressHydrationWarning>
      {formatRelativeListingDate(dateTime, locale, true)}
    </time>
  );
}
