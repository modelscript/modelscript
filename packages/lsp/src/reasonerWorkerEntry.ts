// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-safe Web Worker entrypoint for background OWL 2 incremental reasoning.
 */

import { installWebWorkerReasonerHost } from "./services/reasoner-worker.js";

installWebWorkerReasonerHost();
