import type {
  ComposerAttachment,
  ComposerDraftSnapshot,
  ComposerMention,
  ComposerSelection,
  NewThreadRequest,
} from "@get-bb/plugin-sdk/app";

type TextPromptInput = Extract<NewThreadRequest["input"][number], { type: "text" }>;
type PromptInputMention = NonNullable<TextPromptInput["mentions"]>[number];

function mapMentionToPromptMention(mention: ComposerMention): PromptInputMention {
  const base = { start: mention.from, end: mention.to };
  switch (mention.kind) {
    case "thread":
      return {
        ...base,
        resource: {
          kind: "thread",
          label: mention.label,
          threadId: mention.threadId,
          ...(mention.projectId !== undefined ? { projectId: mention.projectId } : {}),
        },
      };
    case "project":
      return {
        ...base,
        resource: {
          kind: "project",
          label: mention.label,
          projectId: mention.projectId,
        },
      };
    case "section":
      return {
        ...base,
        resource: {
          kind: "section",
          label: mention.label,
          sectionId: mention.sectionId,
        },
      };
    case "path":
      return {
        ...base,
        resource: {
          kind: "path",
          label: mention.label,
          path: mention.path,
          source: mention.source,
          entryKind: mention.entryKind,
        },
      };
    case "command":
      return {
        ...base,
        resource: {
          kind: "command",
          label: mention.label,
          trigger: mention.trigger,
          name: mention.name,
          source: mention.source,
          origin: mention.origin,
          argumentHint: mention.argumentHint,
        },
      };
    case "attachment":
      return {
        ...base,
        resource: {
          kind: "attachment",
          label: mention.label,
          path: mention.path,
        },
      };
    case "plugin": {
      const wireItemId =
        mention.provider.length > 0 && !mention.id.startsWith(`${mention.provider}:`)
          ? `${mention.provider}:${mention.id}`
          : mention.id;
      return {
        ...base,
        resource: {
          kind: "plugin",
          label: mention.label,
          pluginId: mention.pluginId,
          itemId: wireItemId,
          ...(mention.icon !== undefined ? { icon: mention.icon } : {}),
        },
      };
    }
    default: {
      const _exhaustive: never = mention;
      return _exhaustive;
    }
  }
}

function mapAttachmentToPromptInput(
  attachment: ComposerAttachment,
): NewThreadRequest["input"][number] {
  const ownership =
    attachment.hostId !== undefined
      ? { hostId: attachment.hostId }
      : attachment.sourceProjectId !== undefined
        ? { sourceProjectId: attachment.sourceProjectId }
        : {};

  if (attachment.type === "localImage") {
    return {
      type: "localImage",
      path: attachment.path,
      ...ownership,
    };
  }

  return {
    type: "localFile",
    path: attachment.path,
    ...(attachment.name ? { name: attachment.name } : {}),
    ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
    ...(attachment.sizeBytes && attachment.sizeBytes > 0
      ? { sizeBytes: attachment.sizeBytes }
      : {}),
    ...ownership,
  };
}

export function buildPromptInputFromDraft(draft: ComposerDraftSnapshot): NewThreadRequest["input"] {
  const parts: NewThreadRequest["input"] = [];
  if (draft.text.trim().length > 0 || draft.mentions.length > 0) {
    parts.push({
      type: "text",
      text: draft.text,
      mentions: draft.mentions.map(mapMentionToPromptMention),
    });
  }
  for (const attachment of draft.attachments) {
    parts.push(mapAttachmentToPromptInput(attachment));
  }
  return parts;
}

/**
 * Builds a `NewThreadRequest` from the full-page composer's current selection and
 * draft when background fire or multi-model fan-out runs outside `NewThreadOverlay`.
 */
export function buildNewThreadRequestFromComposer(
  selection: ComposerSelection | null,
  draft: ComposerDraftSnapshot,
): NewThreadRequest | null {
  if (
    !selection?.projectId ||
    !selection.providerId ||
    !selection.model ||
    !selection.reasoningLevel ||
    !selection.permissionMode ||
    !selection.environment
  ) {
    return null;
  }

  const input = buildPromptInputFromDraft(draft);
  if (input.length === 0) return null;

  return {
    projectId: selection.projectId,
    providerId: selection.providerId,
    model: selection.model,
    reasoningLevel: selection.reasoningLevel,
    permissionMode: selection.permissionMode,
    ...(selection.serviceTier !== undefined ? { serviceTier: selection.serviceTier } : {}),
    environment: selection.environment,
    input,
    executionInputSources: {
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
      permissionMode: "explicit",
      ...(selection.serviceTier !== undefined ? { serviceTier: "explicit" } : {}),
    },
  };
}
