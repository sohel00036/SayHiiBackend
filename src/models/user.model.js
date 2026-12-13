import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
    },
    fullName: {
      type: String,
      required: true,
    },
    password: {
      type: String,
      required: true,
      minlength: 6,
    },
    profilePic: {
      type: String,
      default: "",
    },
    isBot: {
      type: Boolean,
      default: false,
    },
    aiQueryCount: {
      type: Number,
      default: 0,
    },
    lastAiQueryDate: {
      type: String,
      default: "",
    },
    // Temporary accounts created by the one-click "Try the live demo" button
    isDemoGuest: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

const User = mongoose.model("User", userSchema);

export default User;
