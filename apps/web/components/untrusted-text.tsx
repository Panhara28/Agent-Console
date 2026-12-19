import { memo } from "react";
import { visible } from "@/lib/untrusted";

/** The only way agent and repository text reaches the page: as a text node. */
export const UntrustedText = memo(function UntrustedText({ text }: Readonly<{ text: string }>) {
  return <bdi className="wrap-anywhere whitespace-pre-wrap">{visible(text)}</bdi>;
});
