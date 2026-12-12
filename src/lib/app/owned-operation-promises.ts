const nativeThen = Promise.prototype.then;

/** Capture both fields before observing either native promise or running failure hooks. */
export function captureOwnedOperationPromises<Result>(operation: { readonly result: Promise<Result>; readonly settled: Promise<void> }) {
  let result: unknown, settled: unknown, resultFailed = false, settledFailed = false, resultError: unknown, settledError: unknown;
  const captureFailures: unknown[] = [];
  try { result = operation.result; } catch (cause) { resultFailed = true; resultError = cause; captureFailures.push(cause); }
  try { settled = operation.settled; } catch (cause) { settledFailed = true; settledError = cause; captureFailures.push(cause); }
  function adopt<T>(value: unknown, failed: boolean, cause: unknown): Promise<T> {
    if (failed) return Promise.reject(cause);
    return new Promise<T>((resolve, reject) => {
      try { nativeThen.call(value as Promise<T>, resolve, reject); }
      catch (error) { captureFailures.push(error); reject(error); }
    });
  }
  const resultPromise = adopt<Result>(result, resultFailed, resultError), settledPromise = adopt<void>(settled, settledFailed, settledError);
  void resultPromise.catch(() => {}); void settledPromise.catch(() => {});
  return Object.freeze({ result: resultPromise, settled: settledPromise, captureFailures: Object.freeze(captureFailures) });
}
