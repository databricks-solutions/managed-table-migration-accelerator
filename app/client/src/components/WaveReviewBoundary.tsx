import type { ReactNode } from 'react';
import { CatalogProvider, useCatalog } from '../context/CatalogProvider';
import { inspection } from '../lib/reviewScope.pure';
import { WaveReviewPanel } from './WaveReviewPanel';

interface Props {
  children: ReactNode;
  onReview: () => void;
  previousToken?: string;
}

/**
 * AppKit retains results while any subscriber uses the same query parameters.
 * A keyed child alone would reuse the page's plan, and a global bumpRefresh
 * would invalidate the caller while it is awaiting approval. Give each read
 * its own provider token and verify the new handshake before mounting queries.
 */
export function WaveReviewBoundary(props: Props) {
  const page = useCatalog();
  return <CatalogProvider><BoundReview page={page} {...props} /></CatalogProvider>;
}

function BoundReview({ page, previousToken, children, onReview }: Props & { page: ReturnType<typeof useCatalog> }) {
  const read = useCatalog();
  if (!read.refreshToken || read.refreshToken === page.refreshToken || read.refreshToken === previousToken
    || read.catalog !== page.catalog || read.schema !== page.schema || read.user !== page.user
    || read.workspaceId !== page.workspaceId || read.workspaceHost !== page.workspaceHost) {
    return <WaveReviewPanel review={inspection('changed')} onReview={onReview} />;
  }
  return children;
}
