import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { User } from '../db/index.js';
import { Invitation } from '../db/index.js';
import { validateSquadComposition } from './squadValidation.js';
import { validateUsername } from './middleware.js';
import { isGuest, isGuestRegistrationAllowed } from './guest.js';

if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET no está definido en las variables de entorno');
}
const JWT_SECRET = process.env.JWT_SECRET;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const hashToVerify = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return hash === hashToVerify;
}

export async function register(username, password, invitationCode, faseJuego) {
  if (typeof username !== 'string' || typeof password !== 'string' || typeof invitationCode !== 'string' ||
      !username || !password || !invitationCode) {
    return { ok: false, error: 'Usuario, contraseña y código de invitación son obligatorios' };
  }
  const usernameCheck = validateUsername(username);
  if (!usernameCheck.ok) {
    return { ok: false, error: usernameCheck.error };
  }
  username = usernameCheck.username;
  if (password.length < 6) {
    return { ok: false, error: 'La contraseña debe tener al menos 6 caracteres' };
  }

  const clave = invitationCode.toUpperCase().trim();

  const existingUser = await User.findOne({ username: username.toLowerCase() });
  if (existingUser) {
    return { ok: false, error: 'El nombre de usuario ya existe' };
  }

  const invitation = await Invitation.findOne({ code: clave });
  if (!invitation) {
    return { ok: false, error: 'Código de invitación inválido' };
  }
  if (invitation.usedBy !== null) {
    return { ok: false, error: 'Este código de invitación ya ha sido utilizado' };
  }

  if (!isGuestRegistrationAllowed(invitation, faseJuego)) {
    return { ok: false, error: 'El registro está cerrado. La competición ya ha comenzado.' };
  }

  // Canje atómico del código: findOneAndUpdate garantiza que dos registros
  // concurrentes con el mismo código no pasen ambos el check (TOCTOU).
  const claimed = await Invitation.findOneAndUpdate(
    { code: clave, usedBy: null },
    { $set: { usedBy: username.toLowerCase() } },
    { new: true }
  );
  if (!claimed) {
    return { ok: false, error: 'Este código de invitación ya ha sido utilizado' };
  }

  const passwordHash = hashPassword(password);

  try {
    await User.create({
      clave,
      username: username.toLowerCase(),
      passwordHash,
      isGuest: isGuest(invitation),
      createdAt: new Date()
    });
  } catch (error) {
    // Liberar el código si la creación del usuario falla (p. ej. clave única duplicada)
    await Invitation.updateOne(
      { code: clave, usedBy: username.toLowerCase() },
      { $set: { usedBy: null } }
    );
    throw error;
  }

  const token = jwt.sign(
    { username: username.toLowerCase() },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  return {
    ok: true,
    token,
    user: { username: username.toLowerCase(), isGuest: isGuest(invitation) }
  };
}

export async function login(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return { ok: false, error: 'Usuario y contraseña son obligatorios' };
  }

  const user = await User.findOne({ username: username.toLowerCase() });
  if (!user || !user.passwordHash) {
    return { ok: false, error: 'Credenciales incorrectas' };
  }

  const isValid = verifyPassword(password, user.passwordHash);
  if (!isValid) {
    return { ok: false, error: 'Credenciales incorrectas' };
  }

  const token = jwt.sign(
    { username: user.username },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  return {
    ok: true,
    token,
    user: {
      username: user.username,
      avatar: user.avatar || null,
      predictionsConfirmed: user.predictionsConfirmed === true,
      isGuest: user.isGuest === true
    }
  };
}

export async function getProfile(username) {
  if (!username) {
    return { ok: false, error: 'Usuario requerido' };
  }

  const user = await User.findOne({ username: username.toLowerCase() });
  if (!user) {
    return { ok: false, error: 'Usuario no encontrado' };
  }

  return {
    ok: true,
    avatar: user.avatar || null,
    isAdmin: user.isAdmin === true,
    predictionsConfirmed: user.predictionsConfirmed === true,
    isGuest: user.isGuest === true,
  };
}

export async function getTakenAvatars() {
  const taken = await User.find({ isGuest: { $ne: true }, avatar: { $ne: null } }).distinct('avatar');
  return taken;
}

export async function getAllPlayers(filter = {}) {
  const users = await User.find(filter, 'username avatar isGuest');
  return users.map(user => ({
    name: user.username,
    avatar: user.avatar || null,
    isGuest: user.isGuest === true,
  }));
}

function isSingleEmoji(value) {
  if (!value) return false;
  if (typeof Intl?.Segmenter === 'function') {
    const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)];
    if (graphemes.length !== 1) return false;
  } else if ([...value].length > 2) {
    return false;
  }
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value);
}

export function isValidAvatar(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.length > 200) return false;
  if (/[<>&"'`]/.test(v)) return false;
  if (/^https:\/\/\S+$/i.test(v)) return true;
  return isSingleEmoji(v);
}

export async function saveProfile(username, profileData) {
  if (!username) {
    return { ok: false, error: 'Usuario requerido' };
  }

  if (profileData.avatar != null && !isValidAvatar(profileData.avatar)) {
    return { ok: false, error: 'Avatar inválido' };
  }

  const user = await User.findOne({ username: username.toLowerCase() });
  if (!user) {
    return { ok: false, error: 'Usuario no encontrado' };
  }

  if (profileData.avatar != null) {
    user.avatar = profileData.avatar.trim();
  }
  await user.save();

  return {
    ok: true,
    avatar: user.avatar
  };
}

export async function getSquad(username) {
  if (!username) {
    return { ok: false, error: 'Usuario requerido' };
  }

  const user = await User.findOne({ username: username.toLowerCase() });
  if (!user) {
    return { ok: false, error: 'Usuario no encontrado' };
  }

  return {
    ok: true,
    squad: user.squad || []
  };
}

export async function saveSquad(username, squad) {
  if (!username) {
    return { ok: false, error: 'Usuario requerido' };
  }

  const composition = validateSquadComposition(squad);
  if (!composition.ok) {
    return { ok: false, error: composition.error };
  }

  const user = await User.findOne({ username: username.toLowerCase() });
  if (!user) {
    return { ok: false, error: 'Usuario no encontrado' };
  }

  user.squad = squad;
  await user.save();

  return {
    ok: true,
    squad: user.squad
  };
}

export async function changePassword(username, currentPassword, newPassword) {
  if (typeof username !== 'string' || typeof currentPassword !== 'string' || typeof newPassword !== 'string' ||
      !username || !currentPassword || !newPassword) {
    return { ok: false, error: 'Usuario, contraseña actual y nueva contraseña son obligatorios' };
  }

  if (newPassword.length < 6) {
    return { ok: false, error: 'La nueva contraseña debe tener al menos 6 caracteres' };
  }

  const user = await User.findOne({ username: username.toLowerCase() });
  if (!user) {
    return { ok: false, error: 'Usuario no encontrado' };
  }

  const isValid = verifyPassword(currentPassword, user.passwordHash);
  if (!isValid) {
    return { ok: false, error: 'La contraseña actual es incorrecta' };
  }

  user.passwordHash = hashPassword(newPassword);
  await user.save();

  return { ok: true, message: 'Contraseña actualizada correctamente' };
}
