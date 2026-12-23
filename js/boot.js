window.App = {
    supabase: null,
    school: null
};

// Dev sites must never open the real schools built into config/schools.v1.json and js/env.js.
// The live site (teacher-diary.technikh.com) and localhost are not affected.
window.isDevSite = /\.(dev\.technikh\.com|pages\.dev)$/.test(window.location.hostname);

window.isAppReady = false;
window.appReadyDetail = null;

function triggerAppReady(detail) {
    window.isAppReady = true;
    window.appReadyDetail = detail;
    window.dispatchEvent(new CustomEvent('appReady', { detail }));
}

window.onAppReady = function(callback) {
    if (typeof callback !== 'function') return;
    if (window.isAppReady) {
        callback(new CustomEvent('appReady', { detail: window.appReadyDetail }));
    } else {
        window.addEventListener('appReady', callback);
    }
};

async function boot() {
    const isOfflineMode = localStorage.getItem('offlineMode') === 'true';
    if (isOfflineMode) {
        // If offline mode is enabled, we skip the school connect flow
        // and just dispatch appReady so the rest of the app can load
        triggerAppReady({ mode: 'offline' });
        return;
    }

    // Detect OAuth callback: Supabase returns access_token in URL hash
    // In this case, let Supabase SDK handle token exchange - do NOT redirect away
    const hash = window.location.hash || '';
    const isOAuthCallback = hash.includes('access_token=') || hash.includes('error=');
    if (isOAuthCallback) {
        // We are on dashboard.html after Google OAuth redirect.
        // Supabase SDK will auto-detect the token from the hash.
        // We need a school context - try to restore it from localStorage,
        // or if none is stored, we allow the session but won't have school info.
        const schoolDataRaw = localStorage.getItem('teacherDiary.school');
        if (schoolDataRaw) {
            try {
                const storedSchool = JSON.parse(schoolDataRaw);
                if (await reconnectStoredSchool(storedSchool)) {
                    return;
                }
            } catch (e) { /* ignore */ }
        }
        // No school stored but we have an OAuth callback: 
        // dispatch already anyway so auth listener can handle the token
        triggerAppReady({ mode: 'oauth-callback' });

        // we can't consume the token without knowing the school's Supabase URL.
        // Redirect back to index.html to start over.
        if (window.location.pathname.endsWith('dashboard.html')) {
            window.location.href = 'index.html';
        }
        return;
    }

    const schoolDataRaw = localStorage.getItem('teacherDiary.school');
    let storedSchool = null;
    
    if (schoolDataRaw) {
        try {
            storedSchool = JSON.parse(schoolDataRaw);
        } catch (e) {
            console.warn("Invalid school data in localStorage.");
        }
    }

    if (await reconnectStoredSchool(storedSchool)) {
        // Connected again from the saved school PIN connection or school code.
    } else {
        // Check if we are on dashboard or slow_learner without a school, if so, redirect to index
        if (window.location.pathname.endsWith('dashboard.html') || window.location.pathname.endsWith('slow_learner.html')) {
             window.location.href = 'index.html';
             return;
        }
        // Dispatch appReady so the landing page can finish loading normally
        triggerAppReady(null);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
} else {
    boot();
}

// ----------------------------------------------------------------
// Two ways to pick the school's Supabase project:
//  1. School PIN: the same PIN service as Ledger (js/school-connection.js).
//     Only the project address and public key are saved, never the PIN.
//  2. School code: config/schools.v1.json (unchanged).
// ----------------------------------------------------------------
function isPinSchool(school) {
    return !!(school && school.connectionType === 'pin');
}

// Reconnects a school saved in localStorage. Returns true when a connection
// attempt was made (the code path shows its own errors), false when nothing
// usable was saved.
async function reconnectStoredSchool(storedSchool) {
    if (!storedSchool) return false;
    if (isPinSchool(storedSchool)) {
        const connection = window.SchoolConnection ? window.SchoolConnection.restore() : null;
        if (!connection) {
            localStorage.removeItem('teacherDiary.school');
            return false;
        }
        connectSupabase(connection.url, connection.anonKey, {
            connectionType: 'pin',
            schoolCode: '',
            schoolName: storedSchool.schoolName || connection.schoolName,
            connectedAt: storedSchool.connectedAt || new Date().toISOString(),
            version: 2
        });
        return true;
    }
    if (storedSchool.schoolCode) {
        await verifyAndConnectSchool(storedSchool.schoolCode);
        return true;
    }
    return false;
}

// Shared last step for both ways: make the client, save the school, tell the app.
function connectSupabase(url, anonKey, school) {
    if (window.supabase) {
        window.App.supabase = window.supabase.createClient(url, anonKey);
    }
    window.App.school = school;
    localStorage.setItem('teacherDiary.school', JSON.stringify(school));

    const overlay = document.getElementById('school-code-overlay');
    if (overlay) overlay.classList.remove('active');

    triggerAppReady({
        schoolCode: school.schoolCode,
        schoolName: school.schoolName,
        connectionType: school.connectionType || 'code'
    });

    const authSchoolName = document.getElementById('auth-school-name');
    if (authSchoolName) {
        authSchoolName.textContent = school.schoolName;
    }

    if (window._pendingAuthTab) {
        const authOverlay = document.getElementById('auth-overlay');
        if (authOverlay) authOverlay.classList.add('active');
        if (typeof window.switchAuthTab === 'function') window.switchAuthTab(window._pendingAuthTab);
        window._pendingAuthTab = null;
    }

    if (window._pendingGoogleLogin) {
        window._pendingGoogleLogin = false;
        if (typeof window.handleGoogleSignIn === 'function') {
            window.handleGoogleSignIn();
        }
    }
}

async function connectWithSchoolPin(pin) {
    const errorMsg = document.getElementById('school-pin-error');
    const submitBtn = document.getElementById('school-pin-submit-btn');
    if (errorMsg) errorMsg.style.display = 'none';
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Connecting...';
    }
    try {
        if (!window.SchoolConnection) throw new Error('School PIN sign-in is not available. Please reload the page.');
        // retrieve() never puts the PIN or the service's reply in its error message.
        const connection = await window.SchoolConnection.retrieve(pin);
        window.SchoolConnection.save(connection);
        connectSupabase(connection.url, connection.anonKey, {
            connectionType: 'pin',
            schoolCode: '',
            schoolName: connection.schoolName,
            connectedAt: new Date().toISOString(),
            version: 2
        });
    } catch (err) {
        if (errorMsg) {
            errorMsg.textContent = (err && err.message) || 'Unable to connect. Please try again.';
            errorMsg.style.display = 'block';
        }
        const overlay = document.getElementById('school-code-overlay');
        if (overlay) overlay.classList.add('active');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Connect';
        }
        const pinInput = document.getElementById('school-pin-input');
        if (pinInput) pinInput.value = '';
    }
}

async function verifyAndConnectSchool(code) {
    const overlay = document.getElementById('school-code-overlay');
    const errorMsg = document.getElementById('school-code-error');
    const submitBtn = document.getElementById('school-code-submit-btn');
    
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Connecting...';
    }
    if (errorMsg) errorMsg.style.display = 'none';

    if (window.isDevSite) {
        if (errorMsg) {
            errorMsg.textContent = 'School codes are switched off on the dev site, because they open real schools.';
            errorMsg.style.display = 'block';
        }
        if (overlay) overlay.classList.add('active');
        localStorage.removeItem('teacherDiary.school');
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Connect';
        }
        return;
    }

    try {
        const response = await fetch('config/schools.v1.json');
        if (!response.ok) throw new Error('Failed to fetch school configuration');
        
        const schools = await response.json();
        const schoolConfig = schools[code];

        if (!schoolConfig) {
            if (errorMsg) {
                errorMsg.innerHTML = "School not found.<br>Please verify the code provided by your school administrator.";
                errorMsg.style.display = 'block';
            }
            if (overlay) overlay.classList.add('active');
            localStorage.removeItem('teacherDiary.school'); // clear invalid state
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Connect';
            }
            return;
        }

        if (schoolConfig.status !== 'active') {
            if (errorMsg) {
                errorMsg.innerHTML = "This school is currently unavailable.<br>Contact your administrator.";
                errorMsg.style.display = 'block';
            }
            if (overlay) overlay.classList.add('active');
            localStorage.removeItem('teacherDiary.school'); // clear invalid state
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Connect';
            }
            return;
        }

        // A school code replaces any saved school PIN connection.
        if (window.SchoolConnection) window.SchoolConnection.clear();
        connectSupabase(schoolConfig.supabaseUrl, schoolConfig.anonKey, {
            connectionType: 'code',
            schoolCode: code,
            schoolName: schoolConfig.schoolName,
            connectedAt: new Date().toISOString(),
            version: 1
        });

    } catch (err) {
        console.error("Error connecting to school:", err);
        if (errorMsg) {
            errorMsg.innerHTML = "An error occurred while connecting. Please check your internet and try again.";
            errorMsg.style.display = 'block';
        }
        if (overlay) overlay.classList.add('active');
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Connect';
        }
    }
}

// Global functions for the UI
window.handleSchoolCodeSubmit = function(event) {
    if (event) event.preventDefault();
    const input = document.getElementById('school-code-input');
    const code = input.value.trim().toUpperCase();
    
    if (!code) {
        const errorMsg = document.getElementById('school-code-error');
        if (errorMsg) {
            errorMsg.textContent = 'Please enter a school code.';
            errorMsg.style.display = 'block';
        }
        return;
    }
    
    verifyAndConnectSchool(code);
};

window.handleSchoolPinSubmit = function(event) {
    if (event) event.preventDefault();
    const input = document.getElementById('school-pin-input');
    const pin = input ? input.value.trim() : '';
    if (!pin) {
        const errorMsg = document.getElementById('school-pin-error');
        if (errorMsg) {
            errorMsg.textContent = 'Please enter your school PIN.';
            errorMsg.style.display = 'block';
        }
        return;
    }
    connectWithSchoolPin(pin);
};

window.switchSchoolConnectTab = function(tab) {
    const usePin = tab !== 'code';
    const pinForm = document.getElementById('school-pin-form');
    const codeForm = document.getElementById('school-code-form');
    const pinTab = document.getElementById('school-tab-pin');
    const codeTab = document.getElementById('school-tab-code');
    const subtitle = document.getElementById('school-connect-subtitle');
    if (pinForm) pinForm.style.display = usePin ? '' : 'none';
    if (codeForm) codeForm.style.display = usePin ? 'none' : '';
    if (pinTab) { pinTab.classList.toggle('active', usePin); pinTab.setAttribute('aria-selected', String(usePin)); }
    if (codeTab) { codeTab.classList.toggle('active', !usePin); codeTab.setAttribute('aria-selected', String(!usePin)); }
    if (subtitle) subtitle.textContent = usePin ? 'Enter the school PIN from your school administrator' : 'Enter your school code to continue';
    const input = document.getElementById(usePin ? 'school-pin-input' : 'school-code-input');
    if (input) input.focus();
};

window.changeSchool = async function() {
    if (window.App && window.App.supabase) {
        try {
            await window.App.supabase.auth.signOut();
        } catch (e) {
            console.warn("Error signing out during changeSchool", e);
        }
    }

    localStorage.removeItem('teacherDiary.school');
    if (window.SchoolConnection) window.SchoolConnection.clear();
    localStorage.removeItem('userRole');
    localStorage.removeItem('cachedProfile');
    localStorage.removeItem('offlineMode');
    localStorage.removeItem('demoUser');
    localStorage.removeItem('teacherDiary.cache');
    localStorage.removeItem('teacherDiary.activities');
    localStorage.removeItem('teacherDiary.timetable');

    window.location.href = 'index.html';
};

window.openLoginFlow = async function(tab = 'login') {
    const schoolDataRaw = localStorage.getItem('teacherDiary.school');
    if (!schoolDataRaw) {
        window._pendingAuthTab = tab;
        const schoolOverlay = document.getElementById('school-code-overlay');
        if (schoolOverlay) schoolOverlay.classList.add('active');
        return;
    }

    try {
        const school = JSON.parse(schoolDataRaw);
        window._pendingAuthTab = tab;
        if (!(await reconnectStoredSchool(school))) throw new Error('No saved school');
        const authOverlay = document.getElementById('auth-overlay');
        if (authOverlay && window.App.supabase) {
            authOverlay.classList.add('active');
            if (typeof window.switchAuthTab === 'function') window.switchAuthTab(tab);
        }
    } catch (error) {
        localStorage.removeItem('teacherDiary.school');
        window._pendingAuthTab = tab;
        const schoolOverlay = document.getElementById('school-code-overlay');
        if (schoolOverlay) schoolOverlay.classList.add('active');
    }
};

window.startGoogleLoginFlow = async function(event) {
    if (event) event.preventDefault();

    const schoolDataRaw = localStorage.getItem('teacherDiary.school');
    window._pendingGoogleLogin = true;

    if (!schoolDataRaw) {
        const schoolOverlay = document.getElementById('school-code-overlay');
        if (schoolOverlay) schoolOverlay.classList.add('active');
        return;
    }

    try {
        const school = JSON.parse(schoolDataRaw);
        if (!(await reconnectStoredSchool(school))) throw new Error('No saved school');
    } catch (error) {
        localStorage.removeItem('teacherDiary.school');
        const schoolOverlay = document.getElementById('school-code-overlay');
        if (schoolOverlay) schoolOverlay.classList.add('active');
    }
};
