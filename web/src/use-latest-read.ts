import { useEffect, useMemo } from "react";
import { LatestRead } from "./latest-read.ts";

export function useLatestRead(scope: string): LatestRead {
  const owner = useMemo(() => new LatestRead(), [scope]);
  useEffect(() => { owner.open(); return () => owner.close(); }, [owner]);
  return owner;
}
