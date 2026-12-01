// SPDX-License-Identifier: AGPL-3.0-or-later

import { installTestSetup } from "../../../scripts/ci/test-setup.js";

export { installTestSetup, type TestSetupOptions } from "../../../scripts/ci/test-setup.js";

const defaultTimeout = Number.parseInt(process.env.TEST_TIMEOUT || "180000", 10);

installTestSetup({ minTimeoutMs: defaultTimeout });
