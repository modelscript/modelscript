// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { computeOrthogonalityError, computeRotationDeterminant } from "../src/kinematics/index.js";
import { lintIgtlDocument } from "../src/lints/index.js";
import { computeIgtlCrc64, IGTL_HEADER_SIZE, parseIgtl, parseIgtlBinary } from "../src/parser/index.js";

describe("OpenIGTLink (.igtl) and PLUS Toolkit (.plus.xml) Parser", () => {
  const samplePlusXml = `<PlusConfiguration version="2.1">
  <DataCollection StartupDelaySec="1.0">
    <DeviceSet Name="SurgicalNavigationSet" Description="NDI Polaris Optical Tracker + Ultrasound">
      <Device Id="TrackerDevice" Type="PolarisTracker" AcquisitionRate="60" ToolReferenceFrame="Tracker">
        <DataSources>
          <DataSource Type="Tool" Id="Stylus" PortName="0" BufferSize="150"/>
          <DataSource Type="Tool" Id="Reference" PortName="1" BufferSize="150"/>
        </DataSources>
        <OutputChannels>
          <OutputChannel Id="TrackerStream"/>
        </OutputChannels>
      </Device>
    </DeviceSet>
  </DataCollection>
  <CoordinateDefinitions>
    <Transform From="StylusTip" To="Stylus"
      Matrix="1 0 0 0  0 1 0 0  0 0 1 150.0  0 0 0 1"
      Error="0.42" Date="2026.01.15"/>
    <Transform From="Stylus" To="Tracker"
      Matrix="1 0 0 10.0  0 1 0 20.0  0 0 1 30.0  0 0 0 1"
      Error="0.18"/>
    <Transform From="Tracker" To="Reference"
      Matrix="1 0 0 5.0  0 1 0 -10.0  0 0 1 40.0  0 0 0 1"
      Error="0.22"/>
  </CoordinateDefinitions>
  <PlusOpenIGTLinkServer MaxNumberOfIgtlMessagesToSend="5" ListeningPort="18944" OutputChannelId="TrackerStream">
    <DefaultClientInfo>
      <MessageTypes>
        <Message Type="TRANSFORM"/>
      </MessageTypes>
      <TransformNames>
        <Transform Name="StylusTipToReference"/>
      </TransformNames>
    </DefaultClientInfo>
  </PlusOpenIGTLinkServer>
  <FiducialRegistration FLE="0.5" FRE="0.45" TRE="0.62" Target="20 15 30">
    <Fiducial Position="-50 -50 0"/>
    <Fiducial Position="50 -50 0"/>
    <Fiducial Position="50 50 0"/>
    <Fiducial Position="-50 50 0"/>
  </FiducialRegistration>
</PlusConfiguration>`;

  it("parses PLUS Toolkit .plus.xml configuration, devices, channels, SE(3) transforms, and IGTL servers", () => {
    const doc = parseIgtl(samplePlusXml, "file:///polaris.plus.xml");
    assert.strictEqual(doc.version, "2.1");
    assert.strictEqual(doc.devices.length, 1);
    assert.strictEqual(doc.devices[0]?.id, "TrackerDevice");
    assert.strictEqual(doc.devices[0]?.acquisitionRate, 60);
    assert.strictEqual(doc.devices[0]?.dataSources.length, 2);
    assert.deepStrictEqual(doc.devices[0]?.outputChannelIds, ["TrackerStream"]);

    assert.strictEqual(doc.transforms.length, 3);
    assert.strictEqual(doc.transforms[0]?.from, "StylusTip");
    assert.strictEqual(doc.transforms[0]?.to, "Stylus");
    assert.strictEqual(doc.transforms[0]?.matrix[11], 150.0);
    assert.strictEqual(doc.transforms[0]?.errorMm, 0.42);

    assert.strictEqual(doc.servers.length, 1);
    assert.strictEqual(doc.servers[0]?.listeningPort, 18944);
    assert.strictEqual(doc.servers[0]?.transformNames[0]?.from, "StylusTip");
    assert.strictEqual(doc.servers[0]?.transformNames[0]?.to, "Reference");

    assert(doc.fiducialConfig !== undefined);
    assert.strictEqual(doc.fiducialConfig?.fiducials.length, 4);

    // JSON round-trip
    const roundTrip = parseIgtl(JSON.stringify(doc));
    assert.strictEqual(roundTrip.transforms.length, 3);
  });

  it("parses OpenIGTLink .igtl XML message stream", () => {
    const igtlStream = `<OpenIGTLinkStream>
      <IgtlMessage Type="TRANSFORM" DeviceName="ProbeToTracker" Matrix="1 0 0 12.5  0 1 0 -4.0  0 0 1 88.0  0 0 0 1" Error="0.3"/>
    </OpenIGTLinkStream>`;
    const doc = parseIgtl(igtlStream, "file:///stream.igtl");
    assert.strictEqual(doc.messages.length, 1);
    assert.strictEqual(doc.transforms.length, 1);
    assert.strictEqual(doc.transforms[0]?.from, "Probe");
    assert.strictEqual(doc.transforms[0]?.to, "Tracker");
    assert.strictEqual(doc.transforms[0]?.matrix[3], 12.5);
  });

  // Official OpenIGTLink test vector from Testing/igtlutil/igtl_test_data_transform.h (106 bytes)
  const officialTransformFrame = Uint8Array.from([
    0x00, 0x01, 0x54, 0x52, 0x41, 0x4e, 0x53, 0x46, 0x4f, 0x52, 0x4d, 0x00, 0x00, 0x00, 0x44, 0x65, 0x76, 0x69, 0x63,
    0x65, 0x4e, 0x61, 0x6d, 0x65, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x49, 0x96, 0x02, 0xd4, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x30, 0xf6, 0xdd, 0x2b, 0x8e, 0xb4, 0xdf, 0x6d,
    0xd2, 0xbf, 0x74, 0x73, 0xcd, 0x3e, 0x49, 0x59, 0xe6, 0xbe, 0x63, 0xdd, 0x98, 0xbe, 0x49, 0x59, 0xe6, 0x3e, 0x12,
    0x49, 0x1b, 0x3f, 0x78, 0x52, 0xd6, 0x3e, 0x63, 0xdd, 0x98, 0x3f, 0x78, 0x52, 0xd6, 0xbd, 0xc8, 0x30, 0xae, 0x42,
    0x38, 0x36, 0x60, 0x41, 0x9b, 0xc4, 0x67, 0x42, 0x38, 0x36, 0x60,
  ]);

  function buildIgtlFrame(
    version: number,
    messageType: string,
    deviceName: string,
    body: Uint8Array,
    timestamp = 0x00000000499602d4n,
  ): Uint8Array {
    const frame = new Uint8Array(IGTL_HEADER_SIZE + body.length);
    const dv = new DataView(frame.buffer);
    dv.setUint16(0, version, false);
    for (let i = 0; i < Math.min(12, messageType.length); i++) {
      frame[2 + i] = messageType.charCodeAt(i);
    }
    for (let i = 0; i < Math.min(20, deviceName.length); i++) {
      frame[14 + i] = deviceName.charCodeAt(i);
    }
    dv.setBigUint64(34, timestamp, false);
    dv.setBigUint64(42, BigInt(body.length), false);
    dv.setBigUint64(50, computeIgtlCrc64(body), false);
    frame.set(body, IGTL_HEADER_SIZE);
    return frame;
  }

  it("decodes official OpenIGTLink v1 binary TRANSFORM frame and verifies ECMA-182 CRC-64", () => {
    assert.strictEqual(officialTransformFrame.length, 106);
    assert.strictEqual(computeIgtlCrc64(officialTransformFrame.subarray(IGTL_HEADER_SIZE)), 0xf6dd2b8eb4df6dd2n);

    for (const doc of [
      parseIgtlBinary(officialTransformFrame, { sourceUri: "file:///test_transform_message.igtl" }),
      parseIgtl(officialTransformFrame, "file:///test_transform_message.igtl"),
      parseIgtl(Buffer.from(officialTransformFrame).toString("latin1"), "file:///test_transform_message.igtl"),
    ]) {
      assert.strictEqual(doc.version, "1");
      assert.strictEqual(doc.messages.length, 1);
      assert.strictEqual(doc.transforms.length, 1);

      const msg = doc.messages[0]!;
      assert.strictEqual(msg.messageType, "TRANSFORM");
      assert.strictEqual(msg.deviceName, "DeviceName");
      assert.strictEqual(msg.headerVersion, 1);
      assert.strictEqual(msg.bodySize, 48);
      assert.strictEqual(msg.crc64, "0xf6dd2b8eb4df6dd2");
      assert.strictEqual(msg.crcValid, true);
      assert(msg.matrix !== undefined);

      const det = computeRotationDeterminant(msg.matrix);
      const orthoErr = computeOrthogonalityError(msg.matrix);
      assert(Math.abs(det - 1.0) < 1e-5);
      assert(orthoErr < 1e-4);

      const diags = lintIgtlDocument(doc).filter((d) => d.severity === "error");
      assert.strictEqual(diags.length, 0);
    }
  });

  it("rejects corrupted OpenIGTLink binary frames on CRC-64 mismatch", () => {
    const corrupted = new Uint8Array(officialTransformFrame);
    corrupted[IGTL_HEADER_SIZE + 10] ^= 0x01;

    assert.throws(() => parseIgtlBinary(corrupted), /CRC-64 mismatch/);
    assert.throws(() => parseIgtl(Buffer.from(corrupted).toString("latin1")), /CRC-64 mismatch/);

    const unchecked = parseIgtlBinary(corrupted, { verifyCrc: false });
    assert.strictEqual(unchecked.messages[0]?.crcValid, false);
  });

  it("decodes multi-frame OpenIGTLink v1/v2+ binary streams with POSITION, STATUS, STRING, IMAGE, and TRANSFORM", () => {
    // 1. POSITION (28 bytes: xyz + quaternion)
    const posBody = new Uint8Array(28);
    const posDv = new DataView(posBody.buffer);
    [10.5, -20.25, 300.0, 0.0, 0.0, 0.0, 1.0].forEach((val, idx) => posDv.setFloat32(idx * 4, val, false));
    const posFrame = buildIgtlFrame(1, "POSITION", "StylusPos", posBody);

    // 2. STATUS (30 bytes + message)
    const statusMsgBytes = new TextEncoder().encode("Tracker OK");
    const statusBody = new Uint8Array(30 + statusMsgBytes.length);
    const statusDv = new DataView(statusBody.buffer);
    statusDv.setUint16(0, 1, false);
    statusDv.setBigInt64(2, 0n, false);
    statusBody.set(new TextEncoder().encode("OK"), 10);
    statusBody.set(statusMsgBytes, 30);
    const statusFrame = buildIgtlFrame(1, "STATUS", "TrackerCtrl", statusBody);

    // 3. STRING (4 bytes header + UTF-8 payload)
    const strPayload = new TextEncoder().encode("CalibrationReady");
    const strBody = new Uint8Array(4 + strPayload.length);
    const strDv = new DataView(strBody.buffer);
    strDv.setUint16(0, 106, false);
    strDv.setUint16(2, strPayload.length, false);
    strBody.set(strPayload, 4);
    const strFrame = buildIgtlFrame(1, "STRING", "NavNote", strBody);

    // 4. IMAGE (72 bytes header + 8 bytes voxel data)
    const imgBody = new Uint8Array(72 + 8);
    const imgDv = new DataView(imgBody.buffer);
    imgDv.setUint16(0, 1, false); // version
    imgDv.setUint8(2, 1); // numComponents
    imgDv.setUint8(3, 3); // uint8
    imgDv.setUint8(4, 1); // big endian
    imgDv.setUint8(5, 1); // RAS
    imgDv.setUint16(6, 2, false);
    imgDv.setUint16(8, 2, false);
    imgDv.setUint16(10, 2, false);
    [1, 0, 0, 0, 1, 0, 0, 0, 1, 15, 25, 35].forEach((val, idx) => imgDv.setFloat32(12 + idx * 4, val, false));
    imgDv.setUint16(66, 2, false);
    imgDv.setUint16(68, 2, false);
    imgDv.setUint16(70, 2, false);
    const imgFrame = buildIgtlFrame(1, "IMAGE", "UltrasoundUS", imgBody);

    // 5. OpenIGTLink v2 extended header TRANSFORM (12B ext header + 48B matrix = 60B body)
    const v2Body = new Uint8Array(12 + 48);
    const v2Dv = new DataView(v2Body.buffer);
    v2Dv.setUint16(0, 12, false); // extHeaderSize
    v2Dv.setUint16(2, 0, false); // metaDataHeaderSize
    v2Dv.setUint32(4, 0, false); // metaDataSize
    v2Dv.setUint32(8, 42, false); // msgId
    [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, -4.0, 88.0].forEach((val, idx) => v2Dv.setFloat32(12 + idx * 4, val, false));
    const v2TransformFrame = buildIgtlFrame(2, "TRANSFORM", "ProbeToTracker", v2Body);

    const stream = new Uint8Array(
      posFrame.length + statusFrame.length + strFrame.length + imgFrame.length + v2TransformFrame.length,
    );
    let cursor = 0;
    for (const part of [posFrame, statusFrame, strFrame, imgFrame, v2TransformFrame]) {
      stream.set(part, cursor);
      cursor += part.length;
    }

    const doc = parseIgtl(stream, "file:///multi.igtl");
    assert.strictEqual(doc.messages.length, 5);

    assert.strictEqual(doc.messages[0]?.messageType, "POSITION");
    assert.deepStrictEqual(doc.messages[0]?.position, [10.5, -20.25, 300.0]);
    assert.deepStrictEqual(doc.messages[0]?.quaternion, [0, 0, 0, 1]);
    assert.strictEqual(doc.messages[0]?.matrix?.[3], 10.5);

    assert.strictEqual(doc.messages[1]?.messageType, "STATUS");
    assert.strictEqual(doc.messages[1]?.statusCode, 1);
    assert.strictEqual(doc.messages[1]?.statusErrorName, "OK");
    assert.strictEqual(doc.messages[1]?.statusMessage, "Tracker OK");

    assert.strictEqual(doc.messages[2]?.messageType, "STRING");
    assert.strictEqual(doc.messages[2]?.stringEncoding, 106);
    assert.strictEqual(doc.messages[2]?.stringValue, "CalibrationReady");

    assert.strictEqual(doc.messages[3]?.messageType, "IMAGE");
    assert.strictEqual(doc.messages[3]?.image?.coordinateSystem, "RAS");
    assert.deepStrictEqual(doc.messages[3]?.image?.size, [2, 2, 2]);
    assert.deepStrictEqual(doc.messages[3]?.image?.originMm, [15, 25, 35]);
    assert.strictEqual(doc.messages[3]?.image?.dataByteLength, 8);

    assert.strictEqual(doc.messages[4]?.messageType, "TRANSFORM");
    assert.strictEqual(doc.messages[4]?.headerVersion, 2);
    assert.strictEqual(doc.transforms.length, 1);
    assert.strictEqual(doc.transforms[0]?.from, "Probe");
    assert.strictEqual(doc.transforms[0]?.to, "Tracker");
    assert.strictEqual(doc.transforms[0]?.matrix[3], 12.5);
    assert.strictEqual(doc.transforms[0]?.matrix[7], -4.0);
    assert.strictEqual(doc.transforms[0]?.matrix[11], 88.0);
  });
});
