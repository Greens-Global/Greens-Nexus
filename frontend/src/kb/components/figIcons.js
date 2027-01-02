// The icons a figure may name (Neil, 01/01/2027: a course was "very text heavy
// and not very good with icons and graphics"): the app's own icon set, by a
// plain word. backend/kb_blocks.py ICON_NAMES is the same list; Figure.test.jsx
// keeps the two equal, and the content test fails a name that is not in it.
import {
  AlertTriangle, Ban, BookOpen, Building2, Calendar, Camera, Check, CheckCheck, Clock, Copy, CreditCard, CircleDollarSign, Eye, FileLock2, FileText, Files, Flag, Folder, Globe, Hammer, Hand, Hash,
  HeartPulse, HelpCircle, Home, IdCard, Inbox, KeyRound, Landmark, Laptop, Layers, LayoutTemplate, List, ListChecks, LogIn, Mail, MessageSquare, MousePointer2, Paperclip, Pencil, Plug, Presentation,
  Quote, Receipt, Repeat, Scale, Scissors, Search, Send, Share2, ShieldCheck, Smartphone, Smile, Sunrise, Table2, Target, Ticket, Trash2, Undo2, User, UserCheck, UserCog, Users, Wand2, Wrench, X, Zap,
} from 'lucide-react';

export const FIG_ICONS = {
  alert: AlertTriangle, ban: Ban, book: BookOpen, building: Building2, calendar: Calendar, camera: Camera, check: Check, 'check-check': CheckCheck, clock: Clock, copy: Copy, 'credit-card': CreditCard,
  dollar: CircleDollarSign, eye: Eye, 'file-lock': FileLock2, 'file-text': FileText, files: Files, flag: Flag, folder: Folder, globe: Globe, hammer: Hammer, hand: Hand, hash: Hash, 'heart-pulse': HeartPulse,
  'help-circle': HelpCircle, home: Home, 'id-card': IdCard, inbox: Inbox, key: KeyRound, landmark: Landmark, laptop: Laptop, layers: Layers, layout: LayoutTemplate, list: List, 'list-checks': ListChecks,
  'log-in': LogIn, mail: Mail, message: MessageSquare, 'mouse-pointer': MousePointer2, paperclip: Paperclip, pencil: Pencil, plug: Plug, presentation: Presentation, quote: Quote, receipt: Receipt, repeat: Repeat,
  scale: Scale, scissors: Scissors, search: Search, send: Send, share: Share2, 'shield-check': ShieldCheck, smartphone: Smartphone, smile: Smile, sunrise: Sunrise, table: Table2, target: Target, ticket: Ticket,
  trash: Trash2, undo: Undo2, user: User, 'user-check': UserCheck, 'user-cog': UserCog, users: Users, wand: Wand2, wrench: Wrench, x: X, zap: Zap,
};
export const FIG_ICON_NAMES = Object.keys(FIG_ICONS).sort();
