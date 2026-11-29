import { SearchInput } from "@/components/SearchInput";
import {
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";

interface PipelineHeaderProps {
  query: string;
  setQuery: (val: string) => void;
}

export function PipelineHeader({ query, setQuery }: PipelineHeaderProps) {
  return (
    <div className="flex flex-col gap-5 border-b border-border pb-6 lg:flex-row lg:items-end lg:justify-between">
      <div className="min-w-0 max-w-2xl">
        <p className={PAGE_EYEBROW_CLASS}>Sales · Pipeline</p>
        <h1 className={PAGE_TITLE_CLASS}>
          Quote-to-Cash Pipeline
        </h1>
        <p className={PAGE_SUBTITLE_CLASS}>
          Track active opportunities from qualified quotation through invoice realization.
        </p>
      </div>

      <div className="w-full max-w-sm">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder="Search deals..."
        />
      </div>
    </div>
  );
}
