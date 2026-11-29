// SPDX-License-Identifier: AGPL-3.0-or-later

import { UploadIcon } from "@primer/octicons-react";
import { Heading, Text } from "@primer/react";
import { useCallback } from "react";
import { useDropzone } from "react-dropzone";
import type { Translations } from "./util/i18n";

import { ANSATZ_LANGUAGES } from "./constants";
import { fmuBytesToModelica, sspBytesToModelica } from "./util/archive-parser";

const ALL_ACCEPTED_EXTENSIONS = Array.from(
  new Set([...ANSATZ_LANGUAGES.flatMap((lang) => lang.extensions.map((ext) => `.${ext}`)), ".ssp", ".fmu", ".txt"]),
);

interface OpenFileDropzoneProps {
  onFileContent: (content: string, filename?: string) => void;
  colorMode: string;
  translations: Translations;
}

export default function OpenFileDropzone({
  onFileContent,
  colorMode: _colorMode,
  translations,
}: OpenFileDropzoneProps) {
  const onDrop = useCallback(
    (acceptedFiles: File[]) => {
      if (acceptedFiles.length > 0) {
        const file = acceptedFiles[0]!;
        const isArchive = file.name.endsWith(".ssp") || file.name.endsWith(".fmu");
        const isGdsBinaryCandidate = /\.(gds|gds2)$/i.test(file.name);

        if (isArchive) {
          const reader = new FileReader();
          reader.onload = (e) => {
            const buffer = e.target?.result as ArrayBuffer;
            if (buffer) {
              const bytes = new Uint8Array(buffer);
              const nameRaw = file.name.split(".")[0]!;
              // Ensure name is a valid Modelica identifier
              const name = nameRaw.replace(/[^a-zA-Z0-9_]/g, "_");

              if (file.name.endsWith(".ssp")) {
                onFileContent(sspBytesToModelica(name, bytes), `${name}.mo`);
              } else {
                onFileContent(fmuBytesToModelica(name, bytes), `${name}.mo`);
              }
            }
          };
          reader.readAsArrayBuffer(file);
        } else if (isGdsBinaryCandidate) {
          const reader = new FileReader();
          reader.onload = (e) => {
            const buffer = e.target?.result as ArrayBuffer;
            if (buffer) {
              const bytes = new Uint8Array(buffer);
              const isBinaryGds = bytes.length >= 6 && bytes[2] === 0x00 && bytes[3] === 0x02;
              if (isBinaryGds) {
                void import("@modelscript/gdsii/parser").then(({ encodeGdsiiBinaryEnvelope }) => {
                  onFileContent(encodeGdsiiBinaryEnvelope(bytes, file.name), file.name);
                });
              } else {
                onFileContent(new TextDecoder("utf-8").decode(bytes), file.name);
              }
            }
          };
          reader.readAsArrayBuffer(file);
        } else {
          const reader = new FileReader();
          reader.onload = (e) => {
            const content = e.target?.result as string;
            if (content) {
              onFileContent(content, file.name);
            }
          };
          reader.readAsText(file);
        }
      }
    },
    [onFileContent],
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      "text/plain": ALL_ACCEPTED_EXTENSIONS,
      "application/zip": [".ssp", ".fmu"],
      "application/xml": ALL_ACCEPTED_EXTENSIONS.filter((e) =>
        [".xml", ".arxml", ".xodr", ".reqif", ".urdf", ".slx", ".pscx", ".pslx", ".ssd", ".ssv", ".ssm"].includes(e),
      ),
      "application/json": [".json"],
    },
    maxFiles: 1,
  });

  return (
    <div
      {...getRootProps()}
      style={{
        border: "2px dashed",
        borderColor: isDragActive ? "var(--color-accent-emphasis)" : "var(--color-border-default)",
        borderRadius: 6,
        padding: 32,
        textAlign: "center",
        cursor: "pointer",
        backgroundColor: isDragActive ? "var(--color-accent-subtle)" : "var(--color-canvas-subtle)",
        transition: "all 0.2s",
      }}
    >
      <input {...getInputProps()} />
      <UploadIcon size={32} />
      <Heading as="h4" style={{ marginTop: 8, marginBottom: 4 }}>
        {isDragActive ? translations.dropFileHere : translations.dragDropModelica}
      </Heading>
      <Text color="fg.muted">{translations.orClickToSelect}</Text>
    </div>
  );
}
