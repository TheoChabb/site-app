(() => {
  const TABLE = "dchb_7f3a_user_vault";
  const ROLE_TABLE = "dchb_user_roles";
  const config = window.DOMO_SUPABASE_CONFIG || {};
  const authShell = document.getElementById("auth-shell");
  const appShell = document.getElementById("app-shell");
  const authStatus = document.getElementById("auth-status");
  const clientLibrary = window.supabase;
  let client = null;
  let currentSession = null;
  let loadedUserId = null;
  let recoveringPassword = false;

  function setStatus(message, isError = false) {
    authStatus.textContent = message;
    authStatus.classList.toggle("error", isError);
  }

  function showForm(formId) {
    document.querySelectorAll(".auth-form").forEach((form) => {
      form.hidden = form.id !== formId;
    });
    document.querySelectorAll("[data-auth-view]").forEach((button) => {
      button.hidden = button.dataset.authView === formId;
    });
    setStatus("");
  }

  function showAuth(message = "") {
    authShell.hidden = false;
    appShell.hidden = true;
    showForm("login-form");
    setStatus(message);
  }

  function dispatch(name, detail) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }

  async function activateSession(session, eventName) {
    currentSession = session;
    if (!session) {
      if (loadedUserId) dispatch("domochabb:cloud-signed-out");
      loadedUserId = null;
      showAuth(eventName === "SIGNED_OUT" ? "" : "Connecte-toi pour utiliser DomoChabb.");
      return;
    }

    if (eventName === "PASSWORD_RECOVERY") {
      authShell.hidden = false;
      appShell.hidden = true;
      showForm("password-update-form");
      setStatus("Choisis un nouveau mot de passe.");
      return;
    }

    const user = session.user;
    if (!user.email_confirmed_at) {
      const { error } = await client.auth.signOut();
      if (error) {
        console.error("Impossible de fermer une session non confirmée :", error);
        showAuth(`Session non confirmée; déconnexion impossible : ${error.message}`);
        return;
      }
      showAuth("Confirme ton adresse e-mail avant de te connecter.");
      return;
    }
    if (loadedUserId === user.id && eventName !== "USER_UPDATED") return;

    loadedUserId = user.id;
    authShell.hidden = false;
    appShell.hidden = true;
    showForm("login-form");
    setStatus("Chargement de tes données…");
    try {
      const [vaultResult, roleResult] = await Promise.all([
        client.from(TABLE).select("data").eq("user_id", user.id).maybeSingle(),
        client.from(ROLE_TABLE).select("role").eq("user_id", user.id).maybeSingle()
      ]);
      if (vaultResult.error) throw vaultResult.error;
      if (roleResult.error) throw roleResult.error;
      if (!currentSession || currentSession.user.id !== user.id) return;
      dispatch("domochabb:cloud-ready", {
        user,
        data: vaultResult.data ? vaultResult.data.data : null,
        role: roleResult.data ? roleResult.data.role : "user"
      });
    } catch (error) {
      loadedUserId = null;
      console.error("Impossible de charger les données du compte :", error);
      setStatus(`Chargement impossible : ${error.message}`, true);
    }
  }

  if (!clientLibrary || typeof clientLibrary.createClient !== "function") {
    showAuth("La bibliothèque Supabase n’a pas pu être chargée. Vérifie ta connexion puis actualise.");
    setStatus("La bibliothèque Supabase n’a pas pu être chargée. Vérifie ta connexion puis actualise.", true);
    return;
  }
  if (!config.url || !config.anonKey) {
    showAuth("Configure l’URL Supabase et la clé publique dans supabase-config.js pour activer les comptes.");
    setStatus("Configuration Supabase manquante : l’application reste verrouillée.", true);
    return;
  }

  try {
    client = clientLibrary.createClient(config.url, config.anonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
  } catch (error) {
    console.error("Configuration Supabase invalide :", error);
    showAuth(`Configuration Supabase invalide : ${error.message}`);
    return;
  }

  document.getElementById("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;
    setStatus("Connexion…");
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) setStatus(error.message, true);
  });

  document.getElementById("signup-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = document.getElementById("signup-name").value.trim();
    const email = document.getElementById("signup-email").value.trim();
    const password = document.getElementById("signup-password").value;
    setStatus("Création du compte…");
    const { data, error } = await client.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: name },
        emailRedirectTo: window.location.href.split("#")[0]
      }
    });
    if (error) {
      setStatus(error.message, true);
      return;
    }
    if (data.session) {
      setStatus("Compte créé. Vérification de l’adresse e-mail…");
      await activateSession(data.session, "SIGNED_IN");
    } else {
      showForm("login-form");
      setStatus("Compte créé. Consulte tes e-mails pour confirmer ton adresse avant de te connecter.");
    }
  });

  document.getElementById("send-recovery-code").addEventListener("click", async () => {
    const email = document.getElementById("recovery-email").value.trim();
    if (!email) {
      document.getElementById("recovery-email").focus();
      return;
    }
    setStatus("Envoi du code de récupération…");
    const { error } = await client.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.href.split("#")[0]
    });
    if (error) {
      setStatus(error.message, true);
      return;
    }
    document.getElementById("recovery-code-fields").hidden = false;
    document.getElementById("recovery-code").required = true;
    document.getElementById("recovery-new-password").required = true;
    setStatus("Si cette adresse possède un compte, un code vient d’être envoyé.");
  });

  document.getElementById("recovery-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = document.getElementById("recovery-email").value.trim();
    const token = document.getElementById("recovery-code").value.trim();
    const password = document.getElementById("recovery-new-password").value;
    setStatus("Vérification du code…");
    recoveringPassword = true;
    const { error: verifyError } = await client.auth.verifyOtp({ email, token, type: "recovery" });
    if (verifyError) {
      recoveringPassword = false;
      setStatus(verifyError.message, true);
      return;
    }
    setStatus("Mise à jour du mot de passe…");
    const { error: updateError } = await client.auth.updateUser({ password });
    if (updateError) {
      setStatus(updateError.message, true);
      return;
    }
    showForm("login-form");
    setStatus("Mot de passe modifié. Tu peux te connecter.");
    await client.auth.signOut();
    recoveringPassword = false;
  });

  document.getElementById("password-update-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = document.getElementById("new-password").value;
    setStatus("Mise à jour du mot de passe…");
    const { error } = await client.auth.updateUser({ password });
    if (error) {
      setStatus(error.message, true);
      return;
    }
    showForm("login-form");
    setStatus("Mot de passe modifié. Chargement du compte…");
    await activateSession(currentSession, "SIGNED_IN");
  });

  document.getElementById("forgot-password").addEventListener("click", () => {
    document.getElementById("recovery-email").value = document.getElementById("login-email").value;
    showForm("recovery-form");
  });

  document.querySelectorAll("[data-auth-view]").forEach((button) => {
    button.addEventListener("click", () => showForm(button.dataset.authView));
  });

  document.getElementById("signout-button").addEventListener("click", async () => {
    const { error } = await client.auth.signOut();
    if (error) {
      setStatus(`Déconnexion impossible : ${error.message}`, true);
      return;
    }
    currentSession = null;
    loadedUserId = null;
    showAuth("Tu es déconnecté.");
    dispatch("domochabb:cloud-signed-out");
  });

  window.DomoCloud = {
    async saveData(data, userId) {
      if (!currentSession || currentSession.user.id !== userId) {
        throw new Error("La session a changé avant l’enregistrement; reconnecte-toi pour continuer.");
      }
      const result = await client.from(TABLE).upsert({
        user_id: userId,
        data,
        updated_at: new Date().toISOString()
      }, { onConflict: "user_id" });
      if (result.error) throw result.error;
    },

    async requestCriticalCode() {
      if (!currentSession) throw new Error("Session expirée : reconnecte-toi.");
      const { error } = await client.auth.signInWithOtp({
        email: currentSession.user.email,
        options: { shouldCreateUser: false }
      });
      if (error) throw error;
    },

    async verifyCriticalCode(token) {
      if (!currentSession) throw new Error("Session expirée : reconnecte-toi.");
      const originalUserId = currentSession.user.id;
      const { data, error } = await client.auth.verifyOtp({
        email: currentSession.user.email,
        token,
        type: "email"
      });
      if (error) throw error;
      if (!data.user || data.user.id !== originalUserId) {
        await client.auth.signOut();
        loadedUserId = null;
        throw new Error("Le code ne correspond pas au compte connecté.");
      }
      currentSession = data.session;
    },

    async updateEmail(email) {
      if (!currentSession) throw new Error("Session expirée : reconnecte-toi.");
      const { error } = await client.auth.updateUser({ email });
      if (error) throw error;
    },

    async updatePassword(password) {
      if (!currentSession) throw new Error("Session expirée : reconnecte-toi.");
      const { error } = await client.auth.updateUser({ password });
      if (error) throw error;
    }
  };

  client.auth.onAuthStateChange((eventName, session) => {
    if (recoveringPassword && eventName !== "SIGNED_OUT") {
      currentSession = session;
      return;
    }
    if (eventName === "SIGNED_OUT") recoveringPassword = false;
    window.setTimeout(() => {
      activateSession(session, eventName).catch((error) => {
        console.error("Échec du traitement de la session :", error);
        setStatus(`Erreur de session : ${error.message}`, true);
      });
    }, 0);
  });

  client.auth.getSession().then(({ data, error }) => {
    if (error) throw error;
    return activateSession(data.session, data.session ? "INITIAL_SESSION" : "SIGNED_OUT");
  }).catch((error) => {
    console.error("Impossible de vérifier la session :", error);
    showAuth(`Impossible de vérifier la session : ${error.message}`);
  });
})();
