import type { PropertyInventoryItem } from "./types.ts";

function fmtDateDaysAgo(daysAgo: number, timeStr: string): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${yy}, ${timeStr}`;
}

export function buildSampleWhatsAppExports(): Array<{ fileName: string; buyerName: string; txt: string }> {
  return [
    {
      fileName: "WhatsApp Chat with Sharma Ji.txt",
      buyerName: "Sharma Ji",
      txt: [
        `${fmtDateDaysAgo(42, "11:15 am")} - Sharma Ji: Namaste bhai, Sector 75 Noida mein 3BHK dekhna hai family ke liye, budget 1.15 Cr tak hai.`,
        `${fmtDateDaysAgo(42, "11:22 am")} - You: Namaste Sharma ji, 3 options ready hain Sector 75 aur 137 mein.`,
        `${fmtDateDaysAgo(6, "5:40 pm")} - Sharma Ji: Bhai bank se 95 lakh ka home loan sanction ho gaya hai, bas east-facing corner unit mil jaye toh is mahine tak final kar denge.`,
        `${fmtDateDaysAgo(5, "6:10 pm")} - You: Ji Sharma ji, Tower C ka 14th floor east facing confirm karke batata hoon.`,
        `${fmtDateDaysAgo(4, "7:18 pm")} - Sharma Ji: Bhai builder se OC aur parking allotment confirm karke kal baat karte hain, Saturday ko wife ke saath token check kar lunga.`,
      ].join("\n"),
    },
    {
      fileName: "WhatsApp Chat with Rahul Verma.txt",
      buyerName: "Rahul Verma",
      txt: [
        `${fmtDateDaysAgo(55, "2:10 pm")} - Rahul Verma: Hi, Sector 137 Noida mein 3BHK chahiye around 95 lakh. Bachon ka DPS school pass hona chahiye.`,
        `${fmtDateDaysAgo(54, "10:05 am")} - You: Ji Rahul ji, Sector 137 ke flats bheje hain.`,
        `${fmtDateDaysAgo(24, "4:30 pm")} - Rahul Verma: Flat accha hai par rate thoda zyada lag raha hai. Aur yahan se school bus gate tak aati hai kya?`,
        `${fmtDateDaysAgo(9, "1:15 pm")} - Rahul Verma: Wife pooch rahi thi ki morning mein school jaane mein traffic toh nahi lagta is road pe? Is hafte decide karna hai.`,
        `${fmtDateDaysAgo(8, "3:00 pm")} - You: Main check karke aapko exact school distance aur alternative bhejta hoon.`,
      ].join("\n"),
    },
    {
      fileName: "WhatsApp Chat with Neha Kapoor.txt",
      buyerName: "Neha Kapoor",
      txt: [
        `${fmtDateDaysAgo(35, "3:20 pm")} - Neha Kapoor: Hello, mujhe Noida Extension ya Sector 76 mein 2BHK chahiye, budget 60-70 lakh hai.`,
        `${fmtDateDaysAgo(35, "3:45 pm")} - You: Sure Neha ji, ready-to-move 2BHK options 65-68L mein bhej raha hoon.`,
        `${fmtDateDaysAgo(12, "6:05 pm")} - Neha Kapoor: Metro station paas ho toh better rahega, 65 lakh tak ready-to-move final karna hai is mahine.`,
        `${fmtDateDaysAgo(11, "11:30 am")} - You: Ji Sector 76 metro se 800m par 2BHK available hai, weekend pe visit rakhein?`,
        `${fmtDateDaysAgo(10, "8:15 pm")} - Neha Kapoor: Haan weekend pe family ko dikhana hai, Friday ko call karna.`,
      ].join("\n"),
    },
    {
      fileName: "WhatsApp Chat with Vikram Malhotra.txt",
      buyerName: "Vikram Malhotra",
      txt: [
        `${fmtDateDaysAgo(28, "9:50 am")} - Vikram Malhotra: Bhai 60-70 lakh ke andar 2BHK chahiye Greater Noida West mein, rental + self use dono dekh raha hoon.`,
        `${fmtDateDaysAgo(28, "10:15 am")} - You: 64L mein 1150 sqft 2BHK hai Gaur City side.`,
        `${fmtDateDaysAgo(18, "7:40 pm")} - Vikram Malhotra: Chalo badiya hai, jab bank paper clear honge toh next month visit karunga.`,
      ].join("\n"),
    },
    {
      fileName: "WhatsApp Chat with Gupta Ji.txt",
      buyerName: "Gupta Ji",
      txt: [
        `${fmtDateDaysAgo(15, "12:05 pm")} - Gupta Ji: Sector 150 ya Sector 75 mein 3BHK dikhana bhai, 80-90 lakh budget maan ke chalo.`,
        `${fmtDateDaysAgo(3, "4:00 pm")} - You: Ji Gupta ji, Sunday ko 3BHK site visit set karte hain.`,
        `${fmtDateDaysAgo(2, "10:45 am")} - Gupta Ji: Theek hai Sunday shaam ko dekhte hain.`,
      ].join("\n"),
    },
    {
      fileName: "WhatsApp Chat with Anil Bansal.txt",
      buyerName: "Anil Bansal",
      txt: [
        `${fmtDateDaysAgo(125, "5:00 pm")} - Anil Bansal: 2BHK chahiye 62 lakh mein Sector 62 Noida side, urgent nahi hai abhi sirf explore kar raha hoon.`,
        `${fmtDateDaysAgo(124, "6:15 pm")} - You: Okay sir, options aane par share karunga.`,
      ].join("\n"),
    },
  ];
}

export function buildSampleCallRecordings(): Array<{
  buyerName: string;
  audioFileName: string;
  daysAgo: number;
  transcript: string;
}> {
  return [
    {
      buyerName: "Sharma Ji",
      audioFileName: "call_sharma_ji_03m42s.mp3",
      daysAgo: 2,
      transcript: [
        "[00:14] Broker: Namaste Sharma ji, ATS Pristine Sector 150 ki OC copy verify ho gayi hai.",
        "[00:28] Sharma Ji: Bahut badhiya bhai, 5 lakh ka token cheque ready rakha hai. Bas parking slot written mein chahiye, Saturday ko final karte hain.",
      ].join("\n"),
    },
    {
      buyerName: "Meera Iyer",
      audioFileName: "call_meera_iyer_02m15s.m4a",
      daysAgo: 10,
      transcript: [
        "[00:09] Meera Iyer: Hi, Sector 76 Noida mein 2BHK dekh rahi hoon, 65 lakh tak ka budget hai, metro ke paas chahiye.",
        "[00:34] Broker: Ji Meera ji, Amrapali Silicon 66L mein ready hai.",
        "[00:48] Meera Iyer: Great, mujhe email par floor plan aur maintenance charges bhej dijiye, is mahine shift hona hai.",
      ].join("\n"),
    },
  ];
}

export function buildSampleEmails(): Array<{
  buyerName: string;
  rawEml: string;
}> {
  const rahulDate = new Date(Date.now() - 5 * 86_400_000).toUTCString();
  const meeraDate = new Date(Date.now() - 8 * 86_400_000).toUTCString();
  return [
    {
      buyerName: "Rahul Verma",
      rawEml: [
        `From: Rahul Verma <rahul.verma@example.com>`,
        `To: broker@acmedeals.in`,
        `Subject: Re: Sector 137 3BHK Floor Plan & DPS School Bus Route`,
        `Date: ${rahulDate}`,
        ``,
        `Hi, maine floor plan dekha. Kya builder society gate se DPS school bus timing confirm karwa sakte hain? Wife school distance ko lekar thoda concerned hai.`,
      ].join("\n"),
    },
    {
      buyerName: "Meera Iyer",
      rawEml: [
        `From: Meera Iyer <meera.iyer@example.com>`,
        `To: broker@acmedeals.in`,
        `Subject: 2BHK Sector 76 Registry & Metro Distance`,
        `Date: ${meeraDate}`,
        ``,
        `Thanks for the call. 62-68 lakh budget mein ready-to-move 2BHK ka exact registry cost breakup share karein please.`,
      ].join("\n"),
    },
  ];
}

export const SAMPLE_INVENTORY: PropertyInventoryItem[] = [
  {
    id: "prop-1",
    title: "Apex Golf Avenue — 3BHK Garden Facing",
    locality: "Sector 75, Noida",
    bhk: 3,
    priceLakhs: 82,
    highlights: "Modular kitchen, ready to move, 600m from metro",
  },
  {
    id: "prop-2",
    title: "Mahagun Moderne — 3BHK Park View",
    locality: "Sector 78 / Sector 76, Noida",
    bhk: 3,
    priceLakhs: 85,
    highlights: "Spacious kitchen, gated society, school bus pickup at gate",
  },
  {
    id: "prop-3",
    title: "Amrapali Silicon — 2BHK Ready Unit",
    locality: "Sector 76, Noida",
    bhk: 2,
    priceLakhs: 66,
    highlights: "800m metro, sunlight corner unit, OC received",
  },
  {
    id: "prop-4",
    title: "Gaur City 2 — 2BHK Family Flat",
    locality: "Greater Noida West",
    bhk: 2,
    priceLakhs: 64,
    highlights: "School inside township, covered parking, immediate registry",
  },
  {
    id: "prop-5",
    title: "ATS Pristine — 3BHK Corner East-Facing",
    locality: "Sector 150, Noida",
    bhk: 3,
    priceLakhs: 112,
    highlights: "Vastu east-facing, 14th floor, OC & parking ready",
  },
];
