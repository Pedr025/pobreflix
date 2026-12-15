export function normalizeSignupEmail(rawEmail) {
  return String(rawEmail || '').trim().toLowerCase();
}

export function validateSignupEmail(rawEmail) {
  const email = normalizeSignupEmail(rawEmail);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return {
      ok: false,
      email,
      error: 'Informe um endereço de e-mail válido.'
    };
  }
  return {
    ok: true,
    email,
    error: ''
  };
}

export function validateSignupPassword(rawPassword) {
  const password = String(rawPassword || '');
  if (password.length < 6) {
    return {
      ok: false,
      error: 'A senha deve ter pelo menos 6 caracteres.'
    };
  }
  return {
    ok: true,
    error: ''
  };
}

export function validateSignupProfile(input = {}) {
  const name = String(input.name || '').trim();
  const bio = String(input.bio || '').trim().slice(0, 300);
  const ageRaw = String(input.age ?? '').trim();
  const ageNum = Number(ageRaw);

  if (name.length < 2) {
    return {
      ok: false,
      name,
      bio,
      age: null,
      error: 'Digite seu nome com pelo menos 2 caracteres.'
    };
  }

  if (!ageRaw || Number.isNaN(ageNum) || !Number.isFinite(ageNum) || ageNum < 1 || ageNum > 120) {
    return {
      ok: false,
      name,
      bio,
      age: null,
      error: 'Informe uma idade válida.'
    };
  }

  return {
    ok: true,
    name: name.slice(0, 80),
    bio,
    age: Math.trunc(ageNum),
    error: ''
  };
}

export function getPasswordRevealState(currentType) {
  const isCurrentlyHidden = String(currentType || 'password').toLowerCase() === 'password';
  const nextType = isCurrentlyHidden ? 'text' : 'password';
  const isVisible = nextType === 'text';

  return {
    nextType,
    isVisible,
    buttonLabel: isVisible ? 'Ocultar' : 'Ver',
    ariaLabel: isVisible ? 'Ocultar senha' : 'Ver senha',
    ariaPressed: isVisible ? 'true' : 'false',
    iconClass: isVisible ? 'fas fa-eye-slash' : 'fas fa-eye'
  };
}

export function getSignupStepMeta(step) {
  if (step === 2 || step === 'password') {
    return {
      step: 'password',
      index: 2,
      total: 3,
      label: 'Passo 2 de 3 · Crie sua senha',
      badge: '2/3'
    };
  }
  if (step === 3 || step === 'profile') {
    return {
      step: 'profile',
      index: 3,
      total: 3,
      label: 'Passo 3 de 3 · Sobre você',
      badge: '3/3'
    };
  }
  if (step === 4 || step === 'verify') {
    return {
      step: 'verify',
      index: 3,
      total: 3,
      label: 'Confirmação de e-mail',
      badge: 'Verificação'
    };
  }
  return {
    step: 'email',
    index: 1,
    total: 3,
    label: 'Passo 1 de 3 · Seu e-mail gratuito',
    badge: '1/3'
  };
}
