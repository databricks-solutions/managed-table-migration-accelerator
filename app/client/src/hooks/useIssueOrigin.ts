import { useSearchParams } from 'react-router';
import { parseIssueOrigin, type IssueOrigin } from '../lib/issueOrigin.pure';

export function useIssueOrigin(): IssueOrigin {
  const [search] = useSearchParams();
  return parseIssueOrigin(search);
}

/** Start an issue trail only when there isn't one already. Never complete a
 * partial saved pin with a different page's wave or recommendation. */
export function useIssueLinkOrigin(start: IssueOrigin): IssueOrigin {
  const saved = useIssueOrigin();
  return saved.plan || saved.wave || saved.focus ? saved : { ...start, ...saved };
}
