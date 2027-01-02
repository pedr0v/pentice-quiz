import { createContext, useContext, useEffect, useRef, useState } from "react";
import { ApiError, ConnectionError } from "../shared/api.ts";
import type { BuildingView, DeskApi } from "./api.ts";

/** What each part of the desk pages needs. */
export type Desk = {
  api: DeskApi;
  building: BuildingView;
  /** Gives the text for an error, or null if the page asks for the token again. */
  describe: (error: unknown) => string | null;
  /** Reads the list of buildings again, for example after a new question count. */
  reloadBuildings: () => Promise<void>;
};

export const DeskContext = createContext<Desk | null>(null);

export function useDesk(): Desk {
  return useContext(DeskContext)!;
}

export function describeError(error: unknown): string {
  if (error instanceof ConnectionError) {
    return "We cannot reach the server. Check your internet connection and try again.";
  }
  if (error instanceof ApiError) return error.message;
  throw error;
}

type PageData<T> = { data?: T; error?: string | null };

/**
 * Reads the data of a page. The old data stays on the screen during a second read. `update`
 * changes the data that is on the screen, for example to add more rows.
 */
export function useData<T>(read: () => Promise<T>) {
  const { describe } = useDesk();
  const [state, setState] = useState<PageData<T>>({});

  // Two reads can end in the other order. Only the last one has the current data.
  const readCount = useRef(0);
  const newest = useRef<Promise<T | undefined>>(Promise.resolve(undefined));

  async function readOnce(count: number): Promise<T | undefined> {
    try {
      const data = await read();
      if (readCount.current === count) setState({ data });
      return data;
    } catch (error) {
      const message = describe(error);
      if (readCount.current === count) setState((old) => ({ ...old, error: message }));
      return undefined;
    }
  }

  /**
   * Gives the data that the page has after the read, or nothing if the read failed. A newer read can
   * replace this one. The page has the current data only when that one ends, so this one waits for it.
   */
  function readAgain(): Promise<T | undefined> {
    const count = ++readCount.current;
    const done = readOnce(count).then((data) =>
      readCount.current === count ? data : newest.current,
    );
    newest.current = done;
    return done;
  }
  const reload = async (): Promise<void> => {
    await readAgain();
  };
  useEffect(() => {
    void reload();
    // Another building makes a new page component, so one read is enough.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const update = (change: (data: T) => T) =>
    setState(({ data, ...rest }) => (data === undefined ? rest : { ...rest, data: change(data) }));
  return { ...state, reload, readAgain, update };
}
