export type ReplyLanguage = "english" | "hinglish" | "hindi";

// Common Hindi words as typed in Roman script. English text almost never contains these.
const HINGLISH_WORDS = new Set([
  "hai", "hain", "ho", "hota", "hoti", "hote", "tha", "thi", "the", "kya", "kyu", "kyun", "kyon", "kaise", "kaisa", "kaun", "kon",
  "kab", "kahan", "kaha", "kitna", "kitni", "kitne", "mein", "me", "mai", "main", "ka", "ki", "ke", "ko", "se", "par", "pe",
  "aur", "ya", "bhi", "nahi", "nhi", "na", "mat", "kr", "kro", "karo", "karna", "karta", "karte", "krna", "kar", "do", "de", "dena",
  "batao", "btao", "bata", "chahiye", "chaiye", "milti", "milta", "milega", "wala", "wali", "wale", "abhi", "ab", "sab", "kuch",
  "koi", "mera", "meri", "mere", "tera", "tumhara", "aap", "aapka", "hum", "hame", "hme", "mujhe", "yeh", "ye", "woh", "wo",
  "isme", "usme", "jab", "tab", "agar", "toh", "to", "lekin", "kyunki", "matlab", "accha", "acha", "haan", "ji", "saal", "din",
  // chat-style short forms
  "sb", "kha", "khan", "honge", "hoga", "hogi", "rha", "rhe", "rhi", "raha", "rahe", "rahi", "kyn", "kese", "kaisi", "skte", "sakte",
  "sakta", "sakti", "puch", "pucha", "poocha", "pooch", "btaya", "bataya", "diya", "liya", "gaya", "gya", "kiya", "kia", "hm", "tm",
  "tum", "unka", "iska", "uska", "kaunsa", "konsa", "wahi", "yahi", "bahut", "bhot", "jo", "jaise", "waise", "jb", "tb", "kb", "h",
  "k", "m", "s", "n", "bhai", "yaar", "isko", "usko", "inko", "unko", "isse", "usse", "iske", "uske", "samjhao", "samjha",
  "bataye", "batayein", "karein", "kariye", "dijiye", "chahta", "chahti", "hal", "nikalo", "likho", "padho", "dekho", "suno",
  // question words and common verbs ("Bhagwat Gita kisne likhi?", "Taj Mahal kisne banaya?")
  "kisne", "kisko", "kise", "kisi", "kis", "kinhone", "jinhone", "unhone", "inhone", "kaunsi", "konsi", "kahaan", "kidhar", "kyaa",
  "likha", "likhi", "likhe", "banaya", "banayi", "banaye", "bana", "bani", "hua", "hui", "hue", "janm", "paida", "mila",
  "mili", "gaye", "gayi", "aaya", "aayi", "aaye", "jata", "jati", "jate", "jaata", "jaati", "kehte", "kahte", "kaha",
  "bataiye", "samjhaiye", "chahiye", "sabse", "pehla", "pehli", "pehle", "baad", "aaj", "kal", "parso", "wahan", "yahan",
  "liye", "wajah", "sahi", "galat", "bada", "badi", "chhota", "chhoti", "naam", "desh", "rajya", "shahar", "logon",
  "paisa", "paise", "rupaye", "kaam", "ghar", "sawal", "jawab", "iski", "uski", "unki", "inki", "apna", "apni", "apne",
  "hamara", "hamari", "kabhi", "kahin", "saath", "bina", "andar", "bahar", "upar", "neeche", "kitno", "kaunse", "konse",
]);

// Words that are ambiguous in English; they only count with other Hinglish evidence.
const AMBIGUOUS = new Set(["the", "do", "me", "main", "to", "na", "par", "pe", "de", "ya", "ab", "mat", "din", "h", "k", "m", "s", "n", "khan", "tum"]);

export function detectLanguage(text: string): ReplyLanguage {
  const devanagari = (text.match(/[\u0900-\u097F]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (devanagari > latin) return "hindi";

  const words = text.toLowerCase().match(/[a-z]+/g) || [];
  if (!words.length) return "english";
  const strong = words.filter((w) => HINGLISH_WORDS.has(w) && !AMBIGUOUS.has(w)).length;
  const weak = words.filter((w) => AMBIGUOUS.has(w)).length;

  // e.g. "up k cm kaun hai" -> strong=2; "Where is the dam located?" -> strong=0
  if (strong >= 2 || (strong >= 1 && (strong + weak) / words.length >= 0.2)) return "hinglish";
  return "english";
}

export function languageInstruction(lang: ReplyLanguage): string {
  switch (lang) {
    case "hindi":
      return "LANGUAGE RULE: The user's latest message is in Hindi (Devanagari). Write your entire reply in Hindi using Devanagari script.";
    case "hinglish":
      return "LANGUAGE RULE: The user's latest message is in Hinglish (Hindi written in English letters). Write your entire reply in Hinglish using English letters only, even if earlier replies were in English. Example style: 'Aapko saal mein 12 casual leave milti hain.' Do not reply in English and do not use Devanagari.";
    default:
      return "LANGUAGE RULE: The user's latest message is in English. Write your entire reply in English only, even if earlier messages in this conversation were in Hindi or Hinglish.";
  }
}

/**
 * True when a reply is clearly in a different language than the one asked for.
 * Only clear cases count (Hinglish is mixed by nature, so English words in it are fine).
 */
export function wrongLanguage(expected: ReplyLanguage, reply: string): boolean {
  // Ignore code, math and links: they are language-neutral.
  const text = reply.replace(/```[\s\S]*?```|`[^`]*`|\$[^$]*\$|https?:\/\/\S+|\[[^\]]*\]\([^)]*\)/g, " ");
  if ((text.match(/[A-Za-z\u0900-\u097F]/g) || []).length < 40) return false; // too short to judge
  const got = detectLanguage(text);
  if (expected === "english") return got !== "english";
  if (expected === "hindi") return got !== "hindi";
  if (got === "hindi") return true; // Hinglish asked, Devanagari given
  // Hinglish asked, plain English given: not a single Hindi word in a reply of 25+ words.
  const words = text.toLowerCase().match(/[a-z]+/g) || [];
  return got === "english" && words.length >= 25 && !words.some((w) => HINGLISH_WORDS.has(w) && !AMBIGUOUS.has(w));
}

export function retryLanguageNote(lang: ReplyLanguage): string {
  const name = lang === "english" ? "English" : lang === "hindi" ? "Hindi (Devanagari script)" : "Hinglish (Hindi in English letters)";
  return `IMPORTANT: Your reply MUST be written entirely in ${name}, because that is the language of the user's latest message. Ignore the language of earlier messages.`;
}
