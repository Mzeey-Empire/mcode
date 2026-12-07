import type { PullRequestBoundedDataMarker } from "@mcode/contracts/pull-requests";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef, type CSSProperties, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { ErrorIcon } from "@/components/ui/icon-map";
import { cn } from "@/lib/utils";

const RESOURCE_VIRTUALIZATION_THRESHOLD = 100;
const RESOURCE_OVERSCAN = 4;

function boundedMessage(
  marker: PullRequestBoundedDataMarker,
  subject: "check records" | "comments",
): string {
  if (marker.reason === "record_limit") {
    return `Record limit reached. Additional ${subject} are not shown.`;
  }
  if (marker.reason === "byte_limit") {
    return `Data limit reached. Additional ${subject} are not shown.`;
  }
  return `Refresh limit reached. Additional ${subject} remain.`;
}

function BoundedDataNotice({
  marker,
  subject,
}: {
  marker: PullRequestBoundedDataMarker;
  subject: "check records" | "comments";
}) {
  return (
    <p
      role="status"
      data-bounded-reason={marker.reason}
      className="mt-2 flex items-start gap-2 bg-hover/30 px-2.5 py-2 text-xs text-muted"
    >
      <ErrorIcon
        size={13}
        aria-hidden
        className="mt-0.5 shrink-0 text-primary/80"
      />
      {boundedMessage(marker, subject)}
    </p>
  );
}

interface ResourceListProps<T> {
  items: readonly T[];
  label: string;
  estimateSize: number;
  getItemKey: (item: T) => string;
  rowClassName: string;
  listClassName?: string;
  renderItem: (item: T) => ReactNode;
}

/** A list of loaded records that virtualizes itself once it is long enough to matter. */
export function ResourceList<T>({
  items,
  label,
  estimateSize,
  getItemKey,
  rowClassName,
  listClassName,
  renderItem,
}: ResourceListProps<T>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const virtualized = items.length > RESOURCE_VIRTUALIZATION_THRESHOLD;
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: virtualized ? items.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => {
      const item = items[index];
      return item ? getItemKey(item) : index;
    },
    overscan: RESOURCE_OVERSCAN,
    useFlushSync: false,
  });

  if (!virtualized) {
    return (
      <ul aria-label={label} className={cn("m-0 list-none p-0", listClassName)}>
        {items.map((item, index) => (
          <li
            key={getItemKey(item)}
            data-provider-node-id={getItemKey(item)}
            aria-posinset={index + 1}
            aria-setsize={items.length}
            className={rowClassName}
          >
            {renderItem(item)}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ScrollArea
      className="h-80 bg-background/20"
      viewportRef={viewportRef}
      viewportProps={{ "aria-label": `${label} viewport` }}
    >
      <ul
        aria-label={label}
        className="relative m-0 list-none p-0"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const item = items[virtualItem.index];
          if (!item) return null;
          const style: CSSProperties = {
            position: "absolute",
            left: 0,
            top: 0,
            width: "100%",
            transform: `translateY(${virtualItem.start}px)`,
          };
          return (
            <li
              key={virtualItem.key}
              ref={(element) => {
                if (element) virtualizer.measureElement(element);
              }}
              data-index={virtualItem.index}
              data-provider-node-id={getItemKey(item)}
              aria-posinset={virtualItem.index + 1}
              aria-setsize={items.length}
              className={rowClassName}
              style={style}
            >
              {renderItem(item)}
            </li>
          );
        })}
      </ul>
    </ScrollArea>
  );
}

/** Shows a resource's loading line or empty line, and its children once it has records. */
export function ResourceListState({
  loading,
  loaded,
  itemCount,
  loadingLabel,
  emptyLabel,
  children,
}: {
  loading: boolean;
  loaded: boolean;
  itemCount: number;
  loadingLabel: string;
  emptyLabel: string;
  children: ReactNode;
}) {
  if (loading && itemCount === 0) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 py-3 text-xs text-muted"
      >
        <Spinner size={12} aria-hidden />
        {loadingLabel}
      </p>
    );
  }
  if (loaded && itemCount === 0) {
    return <p className="py-3 text-xs text-muted">{emptyLabel}</p>;
  }
  return children;
}

/** What follows a resource's records: the bounded-data notice, or a Load more button. */
export function ResourceLoadContinuation({
  boundedData,
  subject,
  hasMore,
  loading,
  onLoadMore,
  loadingLabel,
  loadMoreLabel,
}: {
  boundedData: PullRequestBoundedDataMarker | null;
  subject: "check records" | "comments";
  hasMore: boolean;
  loading: boolean;
  onLoadMore: (() => void) | undefined;
  loadingLabel: string;
  loadMoreLabel: string;
}) {
  if (boundedData) return <BoundedDataNotice marker={boundedData} subject={subject} />;
  if (!hasMore || !onLoadMore) return null;

  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      className="mt-2 w-full text-xs text-muted"
      onClick={onLoadMore}
      disabled={loading}
    >
      {loading ? loadingLabel : loadMoreLabel}
    </Button>
  );
}
