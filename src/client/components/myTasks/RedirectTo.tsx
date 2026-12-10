import { Navigate, useLocation } from "react-router";

// NOTE: the routes of the views before My tasks (fazer-ai/projects#84) open the scope they became,
// keeping the query string (a board's layout, grouping, sort and search), the hash and the history
// state.
export function RedirectTo({ pathname }: { pathname: string }) {
  const location = useLocation();
  return (
    <Navigate
      replace
      to={{ pathname, search: location.search, hash: location.hash }}
      state={location.state}
    />
  );
}
