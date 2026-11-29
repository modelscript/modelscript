// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  formatFederatedPackageName,
  isLocalFederatedNode,
  isReadOnlyRegistryHost,
  isSafeFederatedNodeHost,
  isValidFederatedPackageName,
  parseFederatedPackageName,
  resolveFederatedPackageTarget,
} from "../src/util/federated-package.js";

test("parseFederatedPackageName parses bare, scoped, and ActivityPub federated specifiers", () => {
  const bare = parseFederatedPackageName("Modelica");
  assert.deepEqual(bare, {
    raw: "Modelica",
    localName: "Modelica",
    scope: null,
    node: null,
    packageName: "Modelica",
    isFederated: false,
  });

  const scoped = parseFederatedPackageName("@alice/propulsion");
  assert.deepEqual(scoped, {
    raw: "@alice/propulsion",
    localName: "@alice/propulsion",
    scope: "alice",
    node: null,
    packageName: "propulsion",
    isFederated: false,
  });

  const federated = parseFederatedPackageName("@alice@Ansatz.Social/propulsion");
  assert.deepEqual(federated, {
    raw: "@alice@ansatz.social/propulsion",
    localName: "@alice/propulsion",
    scope: "alice",
    node: "ansatz.social",
    packageName: "propulsion",
    isFederated: true,
  });

  const remote = parseFederatedPackageName("@aero@ansatz.mit.edu/nozzle-v2");
  assert.deepEqual(remote, {
    raw: "@aero@ansatz.mit.edu/nozzle-v2",
    localName: "@aero/nozzle-v2",
    scope: "aero",
    node: "ansatz.mit.edu",
    packageName: "nozzle-v2",
    isFederated: true,
  });
});

test("parseFederatedPackageName rejects traversal and malformed node handles", () => {
  assert.equal(isValidFederatedPackageName(""), false);
  assert.equal(isValidFederatedPackageName("../secret"), false);
  assert.equal(isValidFederatedPackageName("@alice@../pkg"), false);
  assert.equal(isValidFederatedPackageName("@alice@notahost/pkg"), false);
  assert.equal(isValidFederatedPackageName("@alice@.bad.host/pkg"), false);
  assert.equal(isValidFederatedPackageName("@alice@bad.host-/pkg"), false);
  assert.equal(isValidFederatedPackageName("@alice/sub/pkg"), false);
});

test("resolveFederatedPackageTarget maps local node to localName and remote node to remoteNode", () => {
  const local = resolveFederatedPackageTarget("@alice@ansatz.social/propulsion", "https://ansatz.social");
  assert.ok(local);
  assert.equal(local.lookupName, "@alice/propulsion");
  assert.equal(local.remoteNode, null);
  assert.equal(local.remotePackageName, "@alice/propulsion");

  const shadow = resolveFederatedPackageTarget("@alice@registry.modelscript.org/propulsion", "https://ansatz.social");
  assert.ok(shadow);
  assert.equal(shadow.lookupName, "@alice/propulsion");
  assert.equal(shadow.remoteNode, null);

  const remote = resolveFederatedPackageTarget("@aero@ansatz.mit.edu/nozzle", "https://ansatz.social");
  assert.ok(remote);
  assert.equal(remote.lookupName, "@aero@ansatz.mit.edu/nozzle");
  assert.equal(remote.remoteNode, "ansatz.mit.edu");
  assert.equal(remote.remotePackageName, "@aero/nozzle");

  assert.equal(isLocalFederatedNode("ansatz.mit.edu", "https://ansatz.social"), false);
  assert.equal(isLocalFederatedNode("ansatz.social", "https://ansatz.social"), true);
});

test("formatFederatedPackageName attaches node to scoped packages only", () => {
  assert.equal(formatFederatedPackageName("Modelica", "ansatz.social"), "Modelica");
  assert.equal(formatFederatedPackageName("@alice/propulsion", "ansatz.social"), "@alice@ansatz.social/propulsion");
});

test("isSafeFederatedNodeHost blocks SSRF targets and permits public FQDNs", () => {
  assert.equal(isSafeFederatedNodeHost("ansatz.mit.edu"), true);
  assert.equal(isSafeFederatedNodeHost("hub.example.org"), true);
  assert.equal(isSafeFederatedNodeHost("localhost"), false);
  assert.equal(isSafeFederatedNodeHost("127.0.0.1"), false);
  assert.equal(isSafeFederatedNodeHost("169.254.169.254"), false);
  assert.equal(isSafeFederatedNodeHost("api.internal"), false);
  assert.equal(isSafeFederatedNodeHost("printer.local"), false);
});

test("isReadOnlyRegistryHost detects registry.modelscript.org and registry.localhost", () => {
  assert.equal(isReadOnlyRegistryHost("registry.modelscript.org"), true);
  assert.equal(isReadOnlyRegistryHost("registry.modelscript.org:443"), true);
  assert.equal(isReadOnlyRegistryHost("registry.localhost:3001"), true);
  assert.equal(isReadOnlyRegistryHost("ansatz.social"), false);
  assert.equal(isReadOnlyRegistryHost("modelscript.org"), false);
  assert.equal(isReadOnlyRegistryHost(undefined), false);
});
