import React, { useCallback, useState } from "react";
import {
  Pressable,
  Text,
  View,
} from "react-native";
import {
  classifyMobileActionFailure,
  type MobileActionFailureKind,
} from "./mobile-control-policy";
import { styles } from "./styles";

export type MobileActionFeedback =
  | { state: "idle" }
  | { state: "pending"; message: string }
  | { state: "succeeded"; message: string }
  | {
      state: "failed";
      kind: MobileActionFailureKind;
      message: string;
    };

export interface MobileActionController {
  feedback: MobileActionFeedback;
  busy: boolean;
  perform(
    action: () => Promise<unknown>,
    messages: {
      pending: string;
      succeeded: string;
    },
  ): Promise<boolean>;
  clear(): void;
}

export function useMobileAction(
  refresh: () => void,
): MobileActionController {
  const [feedback, setFeedback] =
    useState<MobileActionFeedback>({ state: "idle" });
  const clear = useCallback(() => {
    setFeedback({ state: "idle" });
  }, []);
  const perform = useCallback(async (
    action: () => Promise<unknown>,
    messages: {
      pending: string;
      succeeded: string;
    },
  ) => {
    setFeedback({
      state: "pending",
      message: messages.pending,
    });
    try {
      await action();
      setFeedback({
        state: "succeeded",
        message: messages.succeeded,
      });
      refresh();
      return true;
    } catch (error) {
      const failure = classifyMobileActionFailure(error);
      setFeedback({
        state: "failed",
        kind: failure.kind,
        message: failure.message,
      });
      if (failure.refreshRequired) refresh();
      return false;
    }
  }, [refresh]);
  return {
    feedback,
    busy: feedback.state === "pending",
    perform,
    clear,
  };
}

export function MobileActionNotice({
  controller,
  dark,
}: {
  controller: MobileActionController;
  dark: boolean;
}) {
  if (controller.feedback.state === "idle") return null;
  const failed = controller.feedback.state === "failed";
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.actionNotice,
        dark && styles.actionNoticeDark,
        failed && styles.actionNoticeFailed,
      ]}
    >
      <Text
        style={[
          styles.actionNoticeText,
          dark && styles.textDark,
          failed && styles.actionNoticeTextFailed,
        ]}
      >
        {controller.feedback.message}
      </Text>
      {controller.feedback.state !== "pending" && (
        <Pressable
          accessibilityLabel="Dismiss action message"
          accessibilityRole="button"
          hitSlop={8}
          onPress={controller.clear}
          style={styles.actionNoticeDismiss}
        >
          <Text style={styles.actionNoticeDismissText}>×</Text>
        </Pressable>
      )}
    </View>
  );
}
