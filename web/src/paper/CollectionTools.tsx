import type { ReactNode } from "react";
import { IconSearch } from "../icons";

interface Props {
  search: string;
  onSearch: (value: string) => void;
  children: ReactNode;
  total?: number;
}

export default function CollectionTools({ search, onSearch, children, total }: Props) {
  return (
    <>
      <div className="chapter-tools">
        <label className="chapter-search">
          <IconSearch size={16} />
          <input
            type="search"
            placeholder="Search within this collection"
            aria-label="Search within this collection"
            value={search}
            onChange={(e) => onSearch(e.target.value)}
          />
        </label>
        {children}
      </div>
      {total != null && (
        <div className="chapter-count" role="status">
          {total.toLocaleString()} {total === 1 ? "repository" : "repositories"}
        </div>
      )}
    </>
  );
}
