import { Prisma, type PrismaClient } from "@prisma/client";

export interface DefaultFaqArticle {
  slug: string;
  title: string;
  body: string;
}

export interface DefaultFaqCategory {
  slug: string;
  title: string;
  articles: DefaultFaqArticle[];
}

/** Starter help content. Inserted only when no FAQ categories exist yet. */
export const DEFAULT_SUPPORT_FAQ: DefaultFaqCategory[] = [
  {
    slug: "getting-started",
    title: "Getting started",
    articles: [
      {
        slug: "create-account",
        title: "How do I create a Milox account?",
        body: "Open the Milox Android app from Google Play, or go to milox.in in a browser.\n\nSign up with your email and a password. Milox does not ask for a phone number or phone OTP to create an account.\n\nAfter signup, complete your profile: display name, photo, age range, country, what you are looking for, and at least one interest. A complete profile helps you appear in Discover.",
      },
      {
        slug: "who-can-use",
        title: "Who can use Milox?",
        body: "Milox is for adults aged 18 and older.\n\nIf you are under 18, do not create an account. You can read the Age Policy in Settings → Policies, or on milox.in/age-policy.",
      },
      {
        slug: "phone-number",
        title: "Do I need a phone number to join?",
        body: "No. You can join with email only.\n\nKeep your phone number private. Share it later only if you choose, after you trust the other person.",
      },
      {
        slug: "complete-profile",
        title: "How do I complete my profile?",
        body: "Open your profile and tap Edit profile.\n\nAdd a display name, profile photo, age range, country, relationship goal, and interests. You can also add a bio.\n\nA finished profile is easier for others to understand and more likely to get interests.",
      },
      {
        slug: "edit-username",
        title: "How do I change my name or username?",
        body: "Open your profile → Edit profile.\n\nYou can update your display name, bio, photos, and other profile details anytime.\n\nUsername can be changed once every 15 days. If the change is not available yet, the app will show when you can try again. Usernames must follow Milox community rules.",
      },
      {
        slug: "android-vs-web",
        title: "What can I use on Android, and what works on the website?",
        body: "Milox works on the Android app and on milox.in in a browser. iPhone users can use the website. There is no official iPhone app.\n\nOn both Android and the website you can browse Discover, send interest, chat after a mutual match, post, use Points, buy Premium, and manage Settings.\n\nAndroid-only features:\n• Video calls after mutual chat\n• Uploading Reels\n• Push notifications from the installed app\n• Google Play payments for Premium, Points, and the Verified badge\n\nWebsite payments use Razorpay in India and PayPal for other countries. Use only Google Play or milox.in. Do not install APK files from unknown sites.",
      },
    ],
  },
  {
    slug: "account",
    title: "Account",
    articles: [
      {
        slug: "change-password",
        title: "How do I change my password?",
        body: "Android app:\n1. Open Settings.\n2. Tap Security.\n3. Enter your current password and a new password.\n4. Save.\n\nWebsite:\n1. Open Settings.\n2. Open Security.\n3. Enter your current password and a new password.\n4. Save.\n\nThe new password must be at least 10 characters and include a letter and a number. After the change you may need to log in again.",
      },
      {
        slug: "forgot-password",
        title: "I forgot my password. What should I do?",
        body: "On the login screen, tap Forgot? or Forgot password. You can also open milox.in/forgot-password.\n\nEnter the email on your Milox account and follow the reset link sent to that inbox. If the email does not arrive, check spam and confirm you typed the same email you used to sign up.\n\nIf you still cannot get in, read the FAQ first, then create a support ticket with your username and the email on the account.",
      },
      {
        slug: "delete-android",
        title: "How do I delete my account on the Android app?",
        body: "Account deletion is permanent.\n\n1. Open Settings.\n2. In Danger zone, tap Delete account.\n3. Enter your password.\n4. Type DELETE to confirm.\n5. Tap Delete my account, then confirm Delete forever.\n\nYou will be signed out. Your profile, posts, matches, messages, and Milox Points on this account are removed.\n\nIf you bought Premium through Google Play, cancel that subscription in the Play Store as well. Deleting the Milox account does not cancel Google Play billing.",
      },
      {
        slug: "delete-web",
        title: "How do I delete my account on the website?",
        body: "Account deletion is permanent.\n\n1. Log in at milox.in.\n2. Open Settings.\n3. Open Danger zone.\n4. Tap Delete…\n5. Type DELETE.\n6. Tap Delete forever.\n\nYou will be signed out. Your profile, posts, matches, messages, and Milox Points on this account are removed.\n\nThe public Delete account page at milox.in/delete-account explains what is removed and what may be kept for a limited time for safety or legal reasons.",
      },
      {
        slug: "delete-cannot-login",
        title: "I cannot log in. How do I delete my account?",
        body: "If you can still log in, delete the account from Settings as explained in the Android or website delete FAQ.\n\nIf you cannot log in, email miloxapp@gmail.com from the email address on the Milox account. Include your username if you know it. Milox may ask you to verify ownership before deleting the account.\n\nRequests from an email that does not match the account may not be processed.",
      },
      {
        slug: "after-delete",
        title: "What happens after I delete my account?",
        body: "Deletion is permanent. Your profile, username, posts, Reels, matches, chats, and Points on that account are removed.\n\nSome records may be kept for a limited time for safety, fraud prevention, or legal reasons. Backup copies are cleared on a rolling schedule.\n\nYou can create a new account later unless the previous account was banned. Old Points, matches, and history are not restored. A previous username may not be available again.",
      },
      {
        slug: "cancel-play-subscription",
        title: "How do I cancel a Google Play subscription?",
        body: "If you subscribed to Premium on Android, billing is handled by Google Play.\n\n1. Open the Google Play Store.\n2. Tap your profile picture.\n3. Open Payments & subscriptions → Subscriptions.\n4. Select Milox and cancel.\n\nCancel before the next renewal if you do not want to be charged again. Deleting your Milox account does not cancel the Play subscription by itself.\n\nWebsite Premium is billed through Razorpay or PayPal, not Google Play.",
      },
    ],
  },
  {
    slug: "matching-chat",
    title: "Matching and chat",
    articles: [
      {
        slug: "discover",
        title: "How does Discover work?",
        body: "Open Discover to browse people on Milox.\n\nYou can view a profile, follow someone, send interest, or send a Strike. If you already matched, the profile shows Send Message instead of interest.\n\nKeep your own profile complete so others can find you too.",
      },
      {
        slug: "send-interest",
        title: "How do I send interest?",
        body: "Open a profile in Discover or from a post, then tap Interest or Send interest.\n\nMilox may include a number of free interests each day. After those are used, sending interest uses Milox Points. The current cost is shown before you send. Premium plans may include interest benefits — check the plan details on the Premium screen.\n\nInterest is not a chat. The other person must also be interested before private chat opens.",
      },
      {
        slug: "when-chat-opens",
        title: "When can I chat with someone?",
        body: "Private chat opens only after mutual interest: you send interest, and they send interest back, or you accept their interest.\n\nAfter the match, open Matches or the chat list and start messaging. Chat messages do not charge Points per reply.\n\nYou can also message someone you already matched from their profile with Send Message.",
      },
      {
        slug: "strangers-message",
        title: "Can strangers message me?",
        body: "No. Someone cannot open a private chat with you until there is mutual interest.\n\nIf someone is bothering you, you can block or report them from their profile.",
      },
      {
        slug: "follow",
        title: "How do I follow someone?",
        body: "Open their profile and tap Follow. After you follow, the button shows Following.\n\nFollowing is separate from interest. Follow lets you keep up with their posts. Chat still opens only after mutual interest.",
      },
      {
        slug: "posts-stories-reels",
        title: "What are posts, stories, and Reels?",
        body: "Posts are photos or text you share on your profile and the feed. You can like, comment, save, and send a Strike on a post.\n\nStories are short updates that appear for a limited time.\n\nReels are short videos. You can watch approved Reels on Android and on the website. Uploading a Reel is available in the Android app. Reels are reviewed before other people see them.\n\nIf a post, story, or Reel breaks the rules, open the three-dot menu and report it.",
      },
      {
        slug: "strikes",
        title: "What are Strikes?",
        body: "A Strike is a Points reaction you can send on a profile or post. Open Send Strike, pick a type, and confirm.\n\nEach Strike type uses a different number of Milox Points. The cost is shown before you send. Strikes are a way to stand out. They do not open chat by themselves.\n\nMake sure you have enough Points. You can check your balance in Settings → Milox Points.",
      },
      {
        slug: "video-calls",
        title: "How do video calls work?",
        body: "Video calls are available in the Android app after mutual-interest chat opens. They are not available on the milox.in website.\n\nOpen the chat with your match and start a video call from the chat screen. Allow camera and microphone access when the phone asks.\n\nIf the call screen shows a Points cost per minute, you need enough Milox Points to start and continue the call. If video calls are turned off, the option will not appear.",
      },
      {
        slug: "profile-views",
        title: "Who viewed my profile?",
        body: "Profile views are a Premium feature.\n\nOn Discover, open Who viewed your profile. If you are on a free plan, Milox will ask you to upgrade to see the list.\n\nPremium details are on the Premium screen in the app or on the website.",
      },
    ],
  },
  {
    slug: "points-payments",
    title: "Points and payments",
    articles: [
      {
        slug: "what-are-points",
        title: "What are Milox Points?",
        body: "Milox Points are the in-app balance used for some actions, such as sending interest after free daily interests, sending Strikes, and video calls when a per-minute cost is shown.\n\nNew accounts receive a welcome bonus of 500 Milox Points.\n\nOpen Settings → Milox Points to see your balance, history, check-in, and buy options. Chat replies after a match do not cost Points.",
      },
      {
        slug: "earn-points",
        title: "How do I get more Points?",
        body: "Open Settings → Milox Points.\n\nYou can earn Points from the welcome bonus, daily check-in, some post rewards, and rewarded ads when that option is available. You can also buy Points packs.\n\nThe points page shows what is available on your account right now.",
      },
      {
        slug: "buy-points-android",
        title: "How do I buy Points on the Android app?",
        body: "1. Open Settings → Milox Points.\n2. Tap buy or the Points pack you want.\n3. Complete payment with Google Play.\n\nWait for the Play purchase to finish. Do not close the app until Milox confirms the Points were added.\n\nIf Play charged you and Points did not arrive, keep the Play order ID and create a support ticket after reading the FAQ.",
      },
      {
        slug: "buy-points-web",
        title: "How do I buy Points on the website?",
        body: "1. Log in at milox.in.\n2. Open Milox Points, then Buy.\n3. Choose a pack and complete checkout.\n\nIn India, checkout uses Razorpay. In other countries, checkout uses PayPal, with a separate choice for PayPal or card.\n\nStay on the page until payment is confirmed. If money was deducted and Points did not arrive, keep the payment ID and create a support ticket after reading the FAQ.",
      },
      {
        slug: "buy-premium",
        title: "How do I buy Premium on Android and on the website?",
        body: "Android app:\nOpen Premium, choose a plan, and pay with Google Play.\n\nWebsite:\nOpen Premium, choose a plan, and complete checkout. India uses Razorpay. Other countries use PayPal, with PayPal and card as separate options.\n\nPlan benefits such as ads off, profile views, or discover boost are listed on the plan card. Read those details before you pay.\n\nTo change or cancel an Android subscription, use Google Play subscriptions. Website billing follows the checkout you used.",
      },
      {
        slug: "verified-badge",
        title: "How do I get a Verified badge?",
        body: "Open Get verified from Premium or the verified offer in the app or on the website.\n\nOn Android, purchase uses Google Play when the badge is mapped to Play. On the website, purchase uses the same country checkout as other paid products: Razorpay in India, PayPal elsewhere.\n\nA Verified badge means the account passed Milox verification checks. It does not let someone skip chat rules, and it does not mean you should send money to anyone.",
      },
      {
        slug: "send-points",
        title: "Can I send Points to someone?",
        body: "Yes, when Points transfer is available. Open the chat or profile action for sending Points, choose the amount, and confirm.\n\nThere is a daily send limit. The transfer screen shows how many sends you have left that day.\n\nOnly send Points to people you know on Milox. Support will never ask you to send Points or money to a personal account.",
      },
      {
        slug: "payment-missing",
        title: "Payment succeeded but Points or Premium did not appear. What should I do?",
        body: "Wait a minute, then pull to refresh Milox Points or reopen Premium.\n\nIf it still did not arrive:\n1. Read this FAQ.\n2. Create a support ticket under Payments.\n3. Include the platform (Android app or website), what you bought, the amount, the date, and the Google Play order ID or Razorpay/PayPal payment ID.\n\nDo not pay a second time until support has checked the first payment.",
      },
      {
        slug: "refunds",
        title: "How do refunds work?",
        body: "Refund rules depend on how you paid.\n\nGoogle Play purchases follow Google Play refund handling. Website Razorpay or PayPal purchases follow the Milox Cancellation & Refund Policy.\n\nRead the policy in Settings → Policies, or at milox.in/cancellation-refund-policy.\n\nIf you need a payment reviewed, create a Payments ticket after reading the FAQ and include the payment ID.",
      },
    ],
  },
  {
    slug: "safety-privacy",
    title: "Safety and privacy",
    articles: [
      {
        slug: "block-someone",
        title: "How do I block someone?",
        body: "Android app:\n1. Open their profile.\n2. Tap the three-dot menu.\n3. Tap Block and confirm.\n\nYou can also block from a post: open the post three-dot menu → Block.\n\nWebsite:\n1. Open their profile.\n2. Open the profile menu.\n3. Tap Block and confirm.\n\nAfter a block, they cannot see your profile or message you. Blocking is the right step if you want no further contact.",
      },
      {
        slug: "unblock-someone",
        title: "How do I unblock someone?",
        body: "Android app:\nSettings → Blocked → Unblock.\n\nWebsite:\nSettings → Blocked → Unblock.\n\nAfter you unblock, they can see your profile again according to your privacy settings. Chat still follows the mutual-interest rule.",
      },
      {
        slug: "report",
        title: "How do I report a person, post, story, or Reel?",
        body: "Open the three-dot menu on the profile, post, story, or Reel, then tap Report. Choose a reason and submit.\n\nReports go to Milox moderation. For urgent safety issues, report first, then block.\n\nIf you need a person to review what happened, create a Safety support ticket after reading the FAQ. Include the username and what happened. Do not send passwords.",
      },
      {
        slug: "private-account",
        title: "How do I make my account private?",
        body: "Android app:\nSettings → Privacy → turn on Private account.\n\nWebsite:\nSettings → Privacy → turn on Private account.\n\nA private account limits who can see your profile details. You can also hide age, country, last seen, and online status on the same Privacy screen.",
      },
      {
        slug: "hide-details",
        title: "How do I hide my age, country, last seen, or online status?",
        body: "Open Settings → Privacy.\n\nTurn on the switch for Hide my age, Hide my country, Hide last seen, or Hide online status.\n\nThese controls are available on both the Android app and the website.",
      },
      {
        slug: "never-send-money",
        title: "Is it safe to share my number or send money?",
        body: "Keep your phone number private until you trust the other person.\n\nNever send money, gift cards, crypto, or Milox Points because someone asks for help, a fee, or a “verification” payment. Milox staff will never ask you to pay them personally.\n\nMeet in a public place if you decide to meet offline. Tell a friend where you are going.\n\nIf someone asks for money or threatens you, block and report them.",
      },
    ],
  },
  {
    slug: "help-support",
    title: "Help and support",
    articles: [
      {
        slug: "contact-support",
        title: "How do I contact Milox support?",
        body: "1. Open Settings → Help & Support.\n2. Open FAQ and read the articles that match your question.\n3. If the FAQ does not solve it, confirm that you read the FAQ, then create a ticket.\n\nChoose the closest category: Account, Payments, Safety, Technical, or Other. Write a clear subject and message. For payments, include the payment ID. For account issues, include your username.\n\nYou can follow replies in Help & Support → My tickets. Support replies also appear in notifications.\n\nExisting tickets can still be opened and replied to from My tickets.",
      },
      {
        slug: "why-faq-first",
        title: "Why do I need to read the FAQ before creating a ticket?",
        body: "Most questions — deleting an account, blocking someone, buying Points, video calls, or privacy — are answered in the FAQ with the exact steps for Android and the website.\n\nReading the FAQ first helps you finish the task faster. If the answer is not there, you can create a ticket after confirming you checked the FAQ.\n\nTickets are for issues the FAQ does not solve, such as a missing payment, a login problem, or a safety report that needs a person to review.",
      },
      {
        slug: "notifications",
        title: "I am not getting notifications. What should I check?",
        body: "Android app:\nAllow notifications for Milox in phone settings. Keep the app updated from Google Play. Open the app once after install so it can register for alerts.\n\nWebsite:\nBrowser notifications depend on the browser permission you granted. The installed Android app is the most reliable way to get push alerts.\n\nAlso open the in-app notification list. Support replies appear there even if a push alert was delayed.",
      },
      {
        slug: "app-not-loading",
        title: "The app or website is not loading. What should I try?",
        body: "Check your internet connection. Switch between Wi-Fi and mobile data if needed.\n\nAndroid: close the app fully and open it again. Update Milox from Google Play.\n\nWebsite: refresh the page, or try milox.in in another browser. Use the official site only.\n\nIf Discover, chat, or payments still fail after that, create a Technical ticket after reading the FAQ. Say whether you are on Android or the website, and what you tapped.",
      },
    ],
  },
];

export async function ensureDefaultSupportFaq(
  database: PrismaClient,
): Promise<{ created: boolean; categories: number; articles: number }> {
  const existing = await database.supportFaqCategory.count();
  if (existing > 0) {
    return { created: false, categories: existing, articles: 0 };
  }

  let articles = 0;
  try {
    await database.$transaction(async (tx) => {
      const raced = await tx.supportFaqCategory.count();
      if (raced > 0) return;
      for (const [categoryIndex, category] of DEFAULT_SUPPORT_FAQ.entries()) {
        const created = await tx.supportFaqCategory.create({
          data: {
            slug: category.slug,
            title: category.title,
            sortOrder: categoryIndex,
            isPublished: true,
          },
        });
        for (const [articleIndex, article] of category.articles.entries()) {
          await tx.supportFaqArticle.create({
            data: {
              categoryId: created.id,
              slug: article.slug,
              title: article.title,
              body: article.body,
              sortOrder: articleIndex,
              isPublished: true,
            },
          });
          articles += 1;
        }
      }
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const categories = await database.supportFaqCategory.count();
      return { created: false, categories, articles: 0 };
    }
    throw error;
  }

  if (articles === 0) {
    const categories = await database.supportFaqCategory.count();
    return { created: false, categories, articles: 0 };
  }

  return {
    created: true,
    categories: DEFAULT_SUPPORT_FAQ.length,
    articles,
  };
}
