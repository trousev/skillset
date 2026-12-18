export interface PluginActivation {
  name: string;
  activate: () => void | Promise<void>;
}

export type ActivationErrorReporter = (pluginName: string, error: unknown) => void;

function defaultReportError(pluginName: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[skillset] Failed to activate plugin "${pluginName}": ${detail}`);
}

function reportSafely(report: ActivationErrorReporter, pluginName: string, error: unknown): void {
  try {
    report(pluginName, error);
  } catch {
    // Reporting failures must never break activation of other plugins.
  }
}

/**
 * Start all plugin activations synchronously, run returned promises in parallel,
 * and isolate sync throws/rejections per plugin. The returned promise waits for
 * all async activators to settle but never rejects.
 */
export function activatePlugins(
  plugins: readonly PluginActivation[],
  reportError: ActivationErrorReporter = defaultReportError,
): Promise<void> {
  const pending: Promise<void>[] = [];

  for (const plugin of plugins) {
    try {
      const result = plugin.activate();
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        pending.push(
          Promise.resolve(result).then(
            () => undefined,
            (error) => {
              reportSafely(reportError, plugin.name, error);
            },
          ),
        );
      }
    } catch (error) {
      reportSafely(reportError, plugin.name, error);
    }
  }

  return Promise.all(pending).then(() => undefined);
}
