// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/conllu — Bidirectional Triple Graph Grammar (TGG) Rules.
 *
 * Establishes declarative bidirectional transformation rules synchronizing:
 *   - TEI P5 XML (`<s>`, `<w>`, `<name>`) <-> Universal Dependencies CoNLL-U
 *     (`ConlluSentence`, `ConlluToken`, `ConlluMisc`)
 */

import { tggComplement, tggDefaultVal, tggEq, tggReconcile, tggRule, type PolyglotConfig } from "@modelscript/dsl";

/**
 * 1. TEI `<s>` <-> CoNLL-U Sentence (`# sent_id = ...`, `# text = ...`).
 */
export const TeiSentenceToConlluSentence = tggRule({
  name: "TeiSentenceToConlluSentence",
  sourceLang: "tei",
  targetLang: "conllu",
  priority: 10,
  source: ($, v) =>
    $["TeiS"]?.({
      xmlId: v("sentId"),
      text: v("sentText"),
      n: v("sentNum"),
    }),
  target: ($, v) =>
    $["ConlluSentence"]?.({
      sentId: v("sentId"),
      text: v("sentText"),
      sentenceIndex: v("sentNum"),
    }),
  where: (v) => [
    tggEq(v("sentId"), v("sentId")),
    tggEq(v("sentText"), v("sentText")),
    tggEq(v("sentNum"), v("sentNum")),
    tggDefaultVal(v("sentNum"), 0),
    tggReconcile(v("sentText"), v("sentText"), "source-wins"),
    tggComplement(["lang", "corresp", "metadata", "newdoc", "newpar", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "xmlId", target: "sentId", transform: "exact" }],
  relation: "aligned",
});

/**
 * 2. TEI `<w>` <-> CoNLL-U Token (ID, FORM, LEMMA, UPOS, FEATS, DEPREL).
 */
export const TeiWordToConlluToken = tggRule({
  name: "TeiWordToConlluToken",
  sourceLang: "tei",
  targetLang: "conllu",
  priority: 10,
  source: ($, v) =>
    $["TeiW"]?.({
      xmlId: v("tokenId"),
      form: v("tokenForm"),
      lemma: v("tokenLemma"),
      pos: v("uposTag"),
      msd: v("morphFeats"),
    }),
  target: ($, v) =>
    $["ConlluToken"]?.({
      id: v("tokenId"),
      form: v("tokenForm"),
      lemma: v("tokenLemma"),
      upos: v("uposTag"),
      feats: v("morphFeats"),
      deprel: v("depRel"),
    }),
  where: (v) => [
    tggEq(v("tokenId"), v("tokenId")),
    tggEq(v("tokenForm"), v("tokenForm")),
    tggEq(v("tokenLemma"), v("tokenLemma")),
    tggEq(v("uposTag"), v("uposTag")),
    tggEq(v("morphFeats"), v("morphFeats")),
    tggDefaultVal(v("depRel"), "dep"),
    tggReconcile(v("uposTag"), v("uposTag"), "target-wins"),
    tggComplement([
      "type",
      "norm",
      "join",
      "xpos",
      "head",
      "deps",
      "misc",
      "sentenceIndex",
      "sourceOffset",
      "endOffset",
    ]),
  ],
  identityKeys: [{ source: "xmlId", target: "id", transform: "exact" }],
  relation: "aligned",
});

/**
 * 3. TEI `<name>` (named entity) <-> CoNLL-U `MISC` Entity annotation.
 */
export const TeiNamedEntityToConlluMisc = tggRule({
  name: "TeiNamedEntityToConlluMisc",
  sourceLang: "tei",
  targetLang: "conllu",
  priority: 10,
  source: ($, v) =>
    $["TeiName"]?.({
      xmlId: v("entityId"),
      type: v("entityType"),
      ref: v("entityRef"),
      label: v("entityLabel"),
    }),
  target: ($, v) =>
    $["ConlluMisc"]?.({
      tokenId: v("entityId"),
      ner: v("entityType"),
      entityRef: v("entityRef"),
      label: v("entityLabel"),
      miscKey: v("miscKey"),
    }),
  where: (v) => [
    tggEq(v("entityId"), v("entityId")),
    tggEq(v("entityType"), v("entityType")),
    tggEq(v("entityRef"), v("entityRef")),
    tggEq(v("entityLabel"), v("entityLabel")),
    tggDefaultVal(v("miscKey"), "Entity"),
    tggReconcile(v("entityType"), v("entityType"), "target-wins"),
    tggComplement(["cert", "key", "subtype", "spaceAfter", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "xmlId", target: "tokenId", transform: "exact" }],
  relation: "aligned",
});

export const conlluTggRules = [TeiSentenceToConlluSentence, TeiWordToConlluToken, TeiNamedEntityToConlluMisc];

export const conlluPolyglotConfig: PolyglotConfig = {
  languages: ["tei", "conllu"],
  rules: conlluTggRules,
  typeMaps: {
    conllu: {
      s: "Sentence",
      w: "Token",
      name: "Misc",
    },
    tei: {
      Sentence: "s",
      Token: "w",
      Misc: "name",
    },
  },
};
