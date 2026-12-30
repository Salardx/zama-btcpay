/**
 * Something that takes a while to make, made before it is needed: the first call starts it, and every call waits for it
 * and gets the same. After a failure the next call has it made again.
 */
export function ahead<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => {
    if (made === undefined) {
      made = make();
      // Whoever waits for it is told. If nobody does yet, there is nobody to tell.
      made.catch(() => {
        made = undefined;
      });
    }
    return made;
  };
}
