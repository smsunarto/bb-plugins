import type { GroupRules } from "../rules";
import { readVideoReview } from "./video-review";

export const MEDIA_RULES: GroupRules = {
  VideoReview: {
    refuses: ({ scenes, mode }) => {
      const review = readVideoReview(scenes, mode);
      return review.ok ? null : review.error;
    },
  },
};
