/**
 * The interface's icon vocabulary, mapped onto Iconsax.
 *
 * Every component imports icons from here by the name that describes what the
 * icon *means* in this product, not by the vendor's name for it. Iconsax uses
 * its own naming (a mic is `Microphone2`, a home is `Home2`, settings is
 * `Setting2`), so mapping once here keeps call sites readable and makes a
 * future icon-set swap a single-file change.
 *
 * Iconsax props: `variant` ('Linear' default | 'Outline' | 'Bold' | 'Bulk' |
 * 'Broken' | 'TwoTone'), `color` (defaults to `currentColor`, so icons inherit
 * text colour), `size`. All other props spread onto the <svg>, so `className`
 * works. There is no `strokeWidth` — weight is baked per variant, which is why
 * the whole set stays optically consistent.
 */

import * as Ix from "iconsax-reactjs";
import type { IconProps } from "iconsax-reactjs";

export type { IconProps };

type Variant = NonNullable<IconProps["variant"]>;

/**
 * Applies a default variant where the reference shows a filled glyph. Callers
 * can still override it.
 *
 * There is deliberately no global size multiplier. An earlier version scaled
 * every icon up to fix the back arrow, but how much of the 24×24 viewBox a
 * glyph fills is per-icon, not per-set: Iconsax's Linear arrows sit small
 * inside it while its Bold shapes fill it, so one factor made the arrows right
 * and the filled sidebar icons 15% too large. The two icons that need a nudge
 * carry it at their own call site instead.
 */
function tune(Base: React.ComponentType<IconProps>, defaultVariant?: Variant) {
  function Tuned({ variant, ...rest }: IconProps) {
    return <Base variant={variant ?? defaultVariant} {...rest} />;
  }
  Tuned.displayName = `Tuned(${Base.displayName ?? "Icon"})`;
  return Tuned;
}

/* ---------------- navigation & chrome ---------------- */
export const Home = tune(Ix.Home2);
export const Settings = tune(Ix.Setting2);
export const Menu = tune(Ix.HamburgerMenu);
export const Bell = tune(Ix.Notification);
export const LogOut = tune(Ix.Logout);
/** The reference renders both theme glyphs filled, not outlined. */
export const Sun = tune(Ix.Sun1, "Bold");
export const Moon = tune(Ix.Moon, "Bold");
/** Theme "follows the system" — neither purely light nor dark. */
export const ThemeSystem = tune(Ix.CloudSunny);
/**
 * Opens the guided tour. The reference glyph is a round outline containing a
 * small angled needle; `Discover` keeps that needle (its outline is a squircle
 * rather than a circle, which is barely legible at 20px). `Radar` has the
 * rounder outline but replaces the needle with a bare line and an open gap,
 * which reads as a timer.
 */
export const Tour = tune(Ix.Discover);

/* ---------------- arrows & disclosure ---------------- */
export const ArrowLeft = tune(Ix.ArrowLeft);
export const ChevronDown = tune(Ix.ArrowDown2);
export const ChevronLeft = tune(Ix.ArrowLeft2);
export const ChevronRight = tune(Ix.ArrowRight2);

/* ---------------- capture ---------------- */
export const Mic = tune(Ix.Microphone2);
export const Monitor = tune(Ix.Monitor);
export const Play = tune(Ix.Play);
export const Pause = tune(Ix.Pause);
export const Backward10 = tune(Ix.Backward10Seconds);
export const Forward10 = tune(Ix.Forward10Seconds);
export const Volume = tune(Ix.VolumeHigh);
export const VolumeOff = tune(Ix.VolumeSlash);
/** Mic + system audio mixed. */
export const AudioMix = tune(Ix.Sound);
/** Stop recording. */
export const StopSquare = tune(Ix.Stop);
export const Upload = tune(Ix.Export);
export const CloudUpload = tune(Ix.DocumentUpload);
export const FileAudio = tune(Ix.MusicSquare);
export const Video = tune(Ix.Video);

/* ---------------- meeting workspace ---------------- */
export const FileText = tune(Ix.DocumentText);
export const ListChecks = tune(Ix.TaskSquare);
/** The meeting page's summary tab and its empty state. */
export const ClipboardText = tune(Ix.ClipboardText);
/** The meeting page's tasks tab: a ticked square. */
export const CheckSquare = tune(Ix.TickSquare);
/** The meeting page's insights tab. */
export const BarChart = tune(Ix.Chart);
export const MessageSquare = tune(Ix.Message);
export const MessageSquareQuote = tune(Ix.MessageText);
export const Pencil = tune(Ix.Edit2);
/** Cut a shareable clip out of the recording. */
export const Clip = tune(Ix.Scissor);
export const Folder = tune(Ix.Folder2);
export const Tag = tune(Ix.Tag);
export const Sparkles = tune(Ix.MagicStar);
export const Search = tune(Ix.SearchNormal1);
export const Filter = tune(Ix.Filter);
export const Download = tune(Ix.DocumentDownload);
export const Share2 = tune(Ix.Share);
export const Send = tune(Ix.Send2);
export const Trash2 = tune(Ix.Trash);
/** A row's overflow menu, "⋯". */
export const More = tune(Ix.More);

/* ---------------- people ---------------- */
export const User = tune(Ix.User);
export const People = tune(Ix.People);
export const UserPlus = tune(Ix.UserAdd);
export const Users = tune(Ix.Profile2User);
export const UsersRound = tune(Ix.People);

/* ---------------- integrations & calendar ---------------- */
export const CalendarDays = tune(Ix.Calendar);
/** Open the full view — a boxed diagonal arrow, as in the calendar header. */
export const Expand = tune(Ix.Maximize3);
export const CalendarCheck = tune(Ix.CalendarTick);
/** Add or edit a meeting — beside the day panel's dialog title. */
export const CalendarEdit = tune(Ix.CalendarEdit);
/** Sync the connected calendars now: two arrows chasing round a circle. */
export const Sync = tune(Ix.Refresh);
export const Link2 = tune(Ix.Link);
/** Disconnect an integration. */
export const Unplug = tune(Ix.CloseCircle);

/* ---------------- billing ---------------- */
export const CreditCard = tune(Ix.Card);
export const Crown = tune(Ix.Crown1);

/* ---------------- security ---------------- */
export const Shield = tune(Ix.Shield);
export const ShieldTick = tune(Ix.ShieldTick);
export const Lock = tune(Ix.Lock);
export const Eye = tune(Ix.Eye);
export const EyeOff = tune(Ix.EyeSlash);

/* ---------------- assistant config ---------------- */
export const Globe = tune(Ix.Global);
export const Briefcase = tune(Ix.Briefcase);
export const Heart = tune(Ix.Heart);
export const CircleHelp = tune(Ix.MessageQuestion);
export const Lightbulb = tune(Ix.Lamp);
export const Headphones = tune(Ix.Headphone);
export const GraduationCap = tune(Ix.Teacher);
/** The assistant's primary objective. */
export const Target = tune(Ix.Gps);
export const Zap = tune(Ix.Flash);

/* ---------------- delivery ---------------- */
export const Mail = tune(Ix.Sms);
export const Smartphone = tune(Ix.Mobile);
/** WhatsApp as a glyph, beside Mail; the full-colour logo is WhatsAppMark in brands.tsx. */
export const WhatsApp = tune(Ix.Whatsapp);

/* ---------------- status ---------------- */
export const CircleCheck = tune(Ix.TickCircle);
export const CircleX = tune(Ix.CloseCircle);
export const TriangleAlert = tune(Ix.Warning2);
export const Clock = tune(Ix.Timer);
/** A time of day — the meeting dialog's time field. `Clock` above is a waiting state. */
export const TimeOfDay = tune(Ix.Clock);
export const InfoCircle = tune(Ix.InfoCircle);
export const TickCircle = tune(Ix.TickCircle);
// No spinner here on purpose. The one that lived here spun Refresh2 — a
// "reload" glyph that wobbled off-centre. Loading states use
// components/ui/Spinner, or better, a skeleton.
export const RotateCw = tune(Ix.ArrowRotateRight);

/**
 * Iconsax has no bare tick — every checkmark is enclosed (TickCircle,
 * TickSquare, …). So the enclosed form *is* the check: call sites that used to
 * draw their own coloured disc around a bare tick now use this directly.
 */
export const Check = tune(Ix.TickCircle, "Bold");

export const Plus = tune(Ix.Add);

/* ---------------- composed ---------------- */

const TunedAdd = tune(Ix.Add);

/**
 * Iconsax has no bare ✕ — only CloseCircle / CloseSquare. Rotating the plus
 * by 45° gives a true cross at the set's own stroke weight, which keeps the
 * modal and dismiss buttons optically consistent with everything else.
 */
export function Close({ className = "", ...rest }: IconProps) {
  return <TunedAdd {...rest} className={`rotate-45 ${className}`} />;
}
