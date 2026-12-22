// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 20 tests: RFC 8878 Zstandard `Compressed_Block` (block type 2) decoding in
// `@modelscript/std/compress/zstd` against `/usr/bin/zstd` v1.5.7 vectors.
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { Zstd, zstdDecompress, zstdDecompressWithLimit } from "@modelscript/std/compress";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

function hexNibble(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c - 48u8) as i32;
  if (c >= 97u8 && c <= 102u8) return (c - 87u8) as i32;
  if (c >= 65u8 && c <= 70u8) return (c - 55u8) as i32;
  return -1;
}

function cstrLen(s: u8*): isize {
  let n: isize = 0;
  unsafe { while (s[n] != 0u8) n += 1; }
  return n;
}

function decodeHex(hex: u8*): u8* {
  let n = cstrLen(hex);
  let byteLen = n / 2;
  unsafe {
    let out = alloc((byteLen if byteLen > 0 else 1) as usize) as u8*;
    for (let i: isize = 0; i < byteLen; i += 1) {
      out[i] = ((hexNibble(hex[i * 2]) << 4) | hexNibble(hex[i * 2 + 1])) as u8;
    }
    return out;
  }
}

function cloneBytes(src: u8*, len: isize): u8* {
  unsafe {
    let dst = alloc((len if len > 0 else 1) as usize) as u8*;
    for (let i: isize = 0; i < len; i += 1) {
      dst[i] = src[i];
    }
    return dst;
  }
}

function checkVectorHex(compHex: u8*, plainHex: u8*): bool {
  let cLen = cstrLen(compHex) / 2;
  let pLen = cstrLen(plainHex) / 2;
  let comp = decodeHex(compHex);
  let plain = decodeHex(plainHex);
  let out = zstdDecompress(comp, cLen) catch (e) { let _e = e; return false; };
  if (out.len != pLen) return false;
  return bytesEqual(out.data as usize, plain as usize, pLen as usize);
}

function checkVectorBytes(compHex: u8*, plain: u8*, pLen: isize): bool {
  let cLen = cstrLen(compHex) / 2;
  let comp = decodeHex(compHex);
  let out = zstdDecompress(comp, cLen) catch (e) { let _e = e; return false; };
  if (out.len != pLen) return false;
  return bytesEqual(out.data as usize, plain as usize, pLen as usize);
}

// 1-stream Huffman (FSE weights) + Predefined FSE sequences + checksum.
export function test_zstd_1stream_huffman_and_fse_seq(): i32 {
  arenaInit(16);

  // Real /usr/bin/zstd -3 --check: 1-stream Huffman (FSE weights) + Predefined LL/OF/ML (modes 0,0,0).
  let v1Comp = "28b52ffd0458650200324a0d06f03952cee71ec821fc1dad1e5680fd3d6f876bbd8307f267ae0337527b3a52fa7210390233ed9a2f57884a42fc79313cbf6fe86f07005e64b5eea01a1a640947c22d798ea5019401d83de10e" as u8*;
  let v1Plain = "6265656562626365616565616565626165626365636265656465656563626362616461616362636262656565656565656261616565646262656265616462616263626565656565646365626163616565616562636165646165656562636165616461646365626261656265616164636561656363656262656261626165656564636365656364656165626265616165636165616265656462616165656562656565626563636565626565646161626365656161616262646561656365656161656563616361656463" as u8*;
  if (!checkVectorHex(v1Comp, v1Plain)) return 1;

  // Real /usr/bin/zstd -3 --check: 1-stream Huffman (FSE weights) + ALL 3 FSE_Compressed tables (modes 2,2,2).
  let v3Buf = new ByteBuffer(1400);
  for (let i: i32 = 0; i < 40; i += 1) {
    v3Buf.writeString("HEADER_" as u8*);
    v3Buf.writeByte(65 + (i % 26));
    v3Buf.writeString("_PAYLOAD_" as u8*);
    let xLen = 3 + (i % 7);
    for (let j: i32 = 0; j < xLen; j += 1) v3Buf.writeByte(120); // 'x'
    v3Buf.writeString("_TAIL_" as u8*);
    v3Buf.writeByte(48 + (i % 10));
    v3Buf.writeByte(10); // '\n'
  }
  let v3Comp = "28b52ffd04587d0500b286181b70570ffcbf7ed11ad2ebffff7c70f8f1c74f1152ca04f0ffef1702c35b9cd2284b16a266927db0b1f141573482f92aa828117ac0820d3cc801dac39cd528262dad30dde4216e36c98e65a89860174c0cfb743af4b5d687ced0c89bf77f22f4280355a861f8fd3f03d0538b011128185c700821225455e4015b2baa62b7419898b46669ad15d638d7501846b29bb4a68b63512ed87265b0e94850888deb81136b411782030cdcbc9b674915dfabe7f7" as u8*;
  if (!checkVectorBytes(v3Comp, v3Buf.data, v3Buf.len)) return 2;

  // Real /usr/bin/zstd -3 --no-check: 1-stream Huffman (FSE weights), 0 sequences, no checksum.
  let v4Comp = "28b52ffd00580d0500c24d2720304f9b0e8792805758432f8e8196632c6cfba9868dd0a88d1ad97b5764440454889083d8e535eff918c885051fe887c084c93647e5a28d1ece6104babd350439c9d8d998ad7b8ae7588029f55a2259f7405c15699d14362b1ca531c825b0ec57c08c66a54e6424343dc4052fba2f6500dab9df6262c95184e41a7e1b9febc52ed9aa068aa47cf04d24823c1677cc761c8e515d7805274c86b3f0f66300" as u8*;
  let v4Plain = "232121212e21232a2557242327214022232a202937225d252e24232120217825243f277022214c213027745b292020243420232021202225212f202121232e222b4d2039272d2723202021212021252e313720342120212620212334232322203b4e2c2324212929213b2c21322a21212d2023682124443b302552213b232927212a27762a23233c222a2b68212a2129292d3a21392223202520212a2d212f24212d2d242528282e2e2120202126662322255e26212e7930232124202024372b2362212121263c233456243d3c2421202124202224222d2625282623" as u8*;
  if (!checkVectorHex(v4Comp, v4Plain)) return 3;

  return 0;
}

// 4-stream Huffman (FSE weights), with and without sequences.
export function test_zstd_4stream_huffman(): i32 {
  arenaInit(16);

  // Real /usr/bin/zstd -3 --check: 4-stream Huffman (sf=1, FSE weights) + 0 sequences (600B).
  let v2Comp = "28b52ffd0458e50b0086255e15a0a50ef9a14d995f52d31a495b64e9ff7f5fd53c015600580056004a0db7a278da343ff98034f6cbb29006aefcf153cdd6a6b8b02d8098099a41115a739bb3770d1b75491670689000808ea08a13b5e2b15df8fcac23591c9b23d72f6929538b5f9871f2afcfa666bd69984fb0e6e9d219add23632a47a9e3e699442de1ffd65c84125dd4ed89238af79c876cfa4973418e9dbc1a65a3b4022f13c81392898b106b16074c98197e953c609dc1cdc22fcbcce225b40f60735aa82439827f8ba8e72eaa11a40a91e0a072a6f39b725bebbcdfaa3c501eda1a89cc96e86019adfcf93bc414bcfaa9122ac97098d9e5360d604e2c11a219efd773a99eb0b67fb9ab504ec8d973eec657f0aec13783323a207953447c33ee4120765ac2b759c6a7989831bcc38e2b76e384110c42007fe2c1a5891517c4103a3bd6f0b8e72fc6c6842b80a0ae4cb863fd60e405d5531cb43b875d91ef063d696101a9d67d2ec36b0ee1a6ae451bfd51657902ef959528a46f94cd1ce9cb87502008295d9ad" as u8*;
  let v2Plain = "657468746b656c73626173736965727475746e726b746179656b6369627973706f756c706e68796c776d7776647768656761706b77617368747263736f746d65736f6c666b6d20786d69646120726765616f69736972727465737472656c7466687a69646773736d717672667768697476656c6c61776b796861716c6d70686561777376677a776e79656c766c61646c687673696c6f73686a746f6f20766f63746e736c6b706c7964677969626364686f64746d6b797564667465627377727379736770617a657264626163686b746970736a6568746378736d6972636966646b6978616577676465206176766f76646b76796e637a6e68776569617272756461656c796b626e76646e74726c6e6f6a656a68797463797273646f6f69656b746b65776c656a6776726e6f7477706f6573616f6f777263687a646561676b74647663656c6e6f6a7462677573747778617464626579746561726a7765616474777378707069727774657368797065656b6e7479797579626269727a736d62767573666573796d746675727475676f6d746f73796e767a616567796b777973742075697674656961686d6c63746c7173706d797772697474747962707673777061656f6b706162616961766265657968636d6c6f6e75797365616e78726472767061776c6b65636f6370726c736a7674656c6e6577616d746662707675736177717774656170616663737269686f6c776c206b767561796a7572776d62646870646d6e6c637579736168636468726174777463716c6679646c696d6c736a6d726b797173646967626666616a61706177676163696a617a6465" as u8*;
  if (!checkVectorHex(v2Comp, v2Plain)) return 1;

  // Real /usr/bin/zstd -3 --check: 4-stream Huffman (sf=1, FSE weights) + repeat sequences (578B).
  let v10Comp = "28b52ffd0458ed0a0026de541f304feafc3c6d920fa99aefd934ab47f4b8c2191009d86187d2104446440802480049004900332d73679904a2059b37c48f7abe46ac4d4cdc474daf17398cfbcaace3d8756f8d3de995183c7e21ffef4d8e1639dbf0bd02f98d9b86ebcad450473a643eb2eb4b4af821e3cdf235f0b0f6cc3c4a0f297fe5f91c21b8389876890a3b0c2e5a64cc24a7d50713e6fa880b37556b8bfea2a2ce54a9ce720ff4069fadcad78db3251b5f8331f586a24995d12ea8bc399d317a2a955a7cd452eb50e143e172cf3c4ee436b879fdf11839a86c2b32991b828ed822379ff2f02d26d34f882fb49e3a658998ee2ecfe9258f1a7b692bd342cc61cb959bea2d5597afb40100090807060504030201150f100c140b8c890a0a05460443a24282d120a1e070a87ec365cdfa61da3d76d33279ee51ff6ed2329f6b67f5274c2a2d45649b5a479926dddf6849c5ba48cf62364ffb665fcfcc0e0100e23d2635058a97a6c7" as u8*;
  let v10Plain = "6173776d6f7262646e6d76667a726565717379716c77636770667765617270627262736d7478736e746f65637165647266656f7373726468736a746966686f76726d6b6b727265656a6a686267736575747264656f6e666175736c7675626f69646f6e796f64736d646b726b74686474766268636c6965667972757579616c6b7267746865646d61616661787072616969706e7565766b79756561737761656973746b72746365776d7261776179636778756e72756b616f67796c20756a6f6c6976746e6165666d77696d69756b207469636978757a6566746c7a746464726e796d61737267646e6664736269736b69637465666872686161776f7261796c67726869636271686677656b7a6f75617572666e666d737a6565616964776d616c616e68646872716673616979206e7473786e796c646569647274646b6d6d7971616f6578746c646d6e6a73686d6f6d706577766d6e626e6c6874616a6d78747265676867636d68676777616f79626e68726d6f736b6379696d6863616465616d677768646f736f6f766169616368676b657175666b78776976736f68636b6c6e797a6662727373676365796d797a6665656a65656674736f696f6965746f7361616a4d41524b45525f5245504541545f53454354494f4e5f313233343536373839304d41524b45525f5245504541545f53454354494f4e5f313233343536373839304d41524b45525f5245504541545f53454354494f4e5f313233343536373839304d41524b45525f5245504541545f53454354494f4e5f31323334353637383930" as u8*;
  if (!checkVectorHex(v10Comp, v10Plain)) return 2;

  return 0;
}

// Raw literals, direct 4-bit Huffman, treeless literals, RLE/repeat FSE modes, repeat offsets.
export function test_zstd_modes_treeless_and_repeat_offsets(): i32 {
  arenaInit(16);

  // Real /usr/bin/zstd -3 --check: raw literals + predefined FSE sequences + repeat match.
  let v5Buf = new ByteBuffer(640);
  for (let i: i32 = 0; i < 12; i += 1) {
    v5Buf.writeString("ModelScript Zstd RFC8878 alpha beta gamma delta! " as u8*);
  }
  v5Buf.writeString("END" as u8*);
  let v5Comp = "28b52ffd0458ed010044034d6f64656c536372697074205a737464205246433838373820616c70686120626574612067616d6d612064656c74612120454e4401008181560a0ae60b949e" as u8*;
  if (!checkVectorBytes(v5Comp, v5Buf.data, v5Buf.len)) return 1;

  // Real /usr/bin/zstd -19 --check: compressed block with repeat offsets (400B).
  let v6Buf = new ByteBuffer(420);
  for (let i: i32 = 0; i < 25; i += 1) {
    v6Buf.writeString("ABCD1234EFGH5678" as u8*);
  }
  let v6Comp = "28b52ffd0468bd000080414243443132333445464748353637380100fa469d4b74e05317" as u8*;
  if (!checkVectorBytes(v6Comp, v6Buf.data, v6Buf.len)) return 2;

  // /usr/bin/zstd-verified direct 4-bit Huffman weights (1-stream, 0 sequences).
  let v7Comp = "28b52ffd24084500008200018121e91800d6f1c8da" as u8*;
  let v7Plain = "0001020000020100" as u8*;
  if (!checkVectorHex(v7Comp, v7Plain)) return 3;

  // /usr/bin/zstd-verified multi-block: Block 1 direct Huffman + RLE modes (LL=1,OF=1,ML=1);
  // Block 2 Treeless literals (type=3) + Repeat FSE modes (LL=3,OF=3,ML=3).
  let v8Comp = "28b52ffd24196c000062000181212c030354020000013d0000434000a502fc018d49d5dd" as u8*;
  let v8Plain = "00010101010002020202000101010102010101010002020202" as u8*;
  if (!checkVectorHex(v8Comp, v8Plain)) return 4;

  // /usr/bin/zstd-verified multi-block: Raw block + Compressed block exercising llVal == 0
  // repeat-offset shifting (rep2=8, rep2=4, rep0-1=3, rep2=8).
  let v9Comp = "28b52ffd241440000041424344454647483d0000000454000100128e19321c" as u8*;
  let v9Plain = "4142434445464748414243484142484142424348" as u8*;
  if (!checkVectorHex(v9Comp, v9Plain)) return 5;

  return 0;
}

// Corruption, invalid state, truncation, and zip-bomb limit enforcement.
export function test_zstd_compressed_errors_and_limits(): i32 {
  arenaInit(16);

  // Use real /usr/bin/zstd compressed frame (v3: 1235B plain, NO declared content size!).
  let v3Hex = "28b52ffd04587d0500b286181b70570ffcbf7ed11ad2ebffff7c70f8f1c74f1152ca04f0ffef1702c35b9cd2284b16a266927db0b1f141573482f92aa828117ac0820d3cc801dac39cd528262dad30dde4216e36c98e65a89860174c0cfb743af4b5d687ced0c89bf77f22f4280355a861f8fd3f03d0538b011128185c700821225455e4015b2baa62b7419898b46669ad15d638d7501846b29bb4a68b63512ed87265b0e94850888deb81136b411782030cdcbc9b674915dfabe7f7" as u8*;
  let v3Len = cstrLen(v3Hex) / 2;
  let v3 = decodeHex(v3Hex);

  // 1. Zip-bomb limit enforced during literal decode (v3 has 107 literals, no declared content size).
  let litCapErr = false;
  let _lc = zstdDecompressWithLimit(v3, v3Len, 50) catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) litCapErr = true;
  };
  if (!litCapErr) return 1;

  // 2. Zip-bomb limit enforced during sequence execution (v3 has 107 literals < 500 < 1235 output).
  let seqCapErr = false;
  let _sc = Zstd.decompressWithLimit(v3, v3Len, 500) catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) seqCapErr = true;
  };
  if (!seqCapErr) return 2;

  // 3. Checksum tamper on compressed frame -> InvalidInput.
  let badCk = cloneBytes(v3, v3Len);
  unsafe { badCk[v3Len - 1] = badCk[v3Len - 1] ^ 0x01u8; }
  let ckErr = false;
  let _ck = zstdDecompress(badCk, v3Len) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) ckErr = true;
  };
  if (!ckErr) return 3;

  // 4. Truncated compressed block -> UnexpectedEof.
  let truncErr = false;
  let _tr = zstdDecompress(v3, 40) catch (e) {
    if (e.kind == ErrorKind.UnexpectedEof) truncErr = true;
  };
  if (!truncErr) return 4;

  // 5. Treeless literals without prior Huffman table -> InvalidInput.
  //    Frame: magic(4) + fhd=0x20 + fcs=4 + bh(last=1, type=2, size=5) + lit_hdr(treeless,sf=0,regen=4,comp=1) + 0x01 + numSeq=0
  let treelessBadHex = "28b52ffd20042d00004340000100" as u8*;
  let tlErr = false;
  let _tl = zstdDecompress(decodeHex(treelessBadHex), cstrLen(treelessBadHex) / 2) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) tlErr = true;
  };
  if (!tlErr) return 5;

  // 6. Repeat sequence mode without prior FSE table -> InvalidInput.
  //    Block: 0 raw literals (0x00), numSeq=1 (0x01), modes=0xFC (all Repeat), bitstream=0x01.
  let repeatBadHex = "28b52ffd20042500000001fc01" as u8*;
  let rpErr = false;
  let _rp = zstdDecompress(decodeHex(repeatBadHex), cstrLen(repeatBadHex) / 2) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) rpErr = true;
  };
  if (!rpErr) return 6;

  // 7. Reserved sequence mode bits set -> InvalidInput.
  let resBadHex = "28b52ffd200425000000010101" as u8*;
  let rsErr = false;
  let _rs = zstdDecompress(decodeHex(resBadHex), cstrLen(resBadHex) / 2) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) rsErr = true;
  };
  if (!rsErr) return 7;

  // 8. Bit flip inside Huffman compressed stream (v2 4-stream frame) -> InvalidInput.
  let v2Hex = "28b52ffd0458e50b0086255e15a0a50ef9a14d995f52d31a495b64e9ff7f5fd53c015600580056004a0db7a278da343ff98034f6cbb29006aefcf153cdd6a6b8b02d8098099a41115a739bb3770d1b75491670689000808ea08a13b5e2b15df8fcac23591c9b23d72f6929538b5f9871f2afcfa666bd69984fb0e6e9d219add23632a47a9e3e699442de1ffd65c84125dd4ed89238af79c876cfa4973418e9dbc1a65a3b4022f13c81392898b106b16074c98197e953c609dc1cdc22fcbcce225b40f60735aa82439827f8ba8e72eaa11a40a91e0a072a6f39b725bebbcdfaa3c501eda1a89cc96e86019adfcf93bc414bcfaa9122ac97098d9e5360d604e2c11a219efd773a99eb0b67fb9ab504ec8d973eec657f0aec13783323a207953447c33ee4120765ac2b759c6a7989831bcc38e2b76e384110c42007fe2c1a5891517c4103a3bd6f0b8e72fc6c6842b80a0ae4cb863fd60e405d5531cb43b875d91ef063d696101a9d67d2ec36b0ee1a6ae451bfd51657902ef959528a46f94cd1ce9cb87502008295d9ad" as u8*;
  let v2Len = cstrLen(v2Hex) / 2;
  let badHuf = cloneBytes(decodeHex(v2Hex), v2Len);
  unsafe { badHuf[60] = badHuf[60] ^ 0xFFu8; }
  let hfErr = false;
  let _hf = zstdDecompress(badHuf, v2Len) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) hfErr = true;
  };
  if (!hfErr) return 8;

  // 9. Match offset exceeding output history -> InvalidInput.
  //    Block: 0 raw literals (0x00), numSeq=1, RLE modes LL=0, OF=0 (rep0=1), ML=0 (ml=3), sentinel=0x01.
  let badOffHex = "28b52ffd20033d000000015400000001" as u8*;
  let boErr = false;
  let _bo = zstdDecompress(decodeHex(badOffHex), cstrLen(badOffHex) / 2) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) boErr = true;
  };
  if (!boErr) return 9;

  return 0;
}
