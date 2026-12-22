import React, { createContext, useContext, useState, useEffect, useRef } from "react";
import {
  generateAESKey,
  exportKey,
  importKey,
  generateStableRequestId,
  importRawKey,
} from "@/utils/encryption";
import { secureStorage } from "@/utils/secureStorage";
import { forgetSeen } from "@/services/replayProtection";
import { useToast } from "@/components/ui/use-toast";
import { db } from "@/utils/indexedDB";
import { useAuth } from "./AuthContext";

// Base interface for items in the list
interface BaseListItem {
  id: string;
  name: string;
  avatar: string;
}

// Modified Contact interface
export interface Contact extends BaseListItem {
  itemType: "contact";
  // keyId?: string; // Identifier for the encrypted key - removed, will be handled by contact.id
  lastActive?: string; // ISO date string
  userGeneratedKey: boolean; // True if the user generated the key, false if scanned from contact
  putRequestId?: string; // For sending messages TO this contact
  getRequestId?: string; // For fetching messages FROM this contact
}

// New Group interface
export interface Group extends BaseListItem {
  itemType: "group";
  memberIds: string[]; // Array of contact IDs
}

export type ContactOrGroup = Contact | Group;

// Removed StoredKeyData interface as key data (string) will be stored directly in DB (encrypted)
// and request IDs will be on the Contact object.

interface ContactsContextType {
  listItems: ContactOrGroup[];
  activeItem: ContactOrGroup | null;
  setActiveItem: (item: ContactOrGroup | null) => void;
  addContact: (
    name: string,
    avatar: string,
    keyData: string,
    userGeneratedKey: boolean,
  ) => Promise<Contact | null>;
  addGroup: (
    name: string,
    memberIds: string[],
    avatar?: string,
    groupId?: string,
  ) => Promise<Group | null>;
  getContactKey: (contactId: string) => Promise<CryptoKey | null>; // Still operates on contactId
  getGetRequestId: (contactId: string) => Promise<string | null>; // For fetching messages
  getPutRequestId: (contactId: string) => Promise<string | null>; // For sending messages
  generateContactKey: () => Promise<string>; // For contacts
  // Contacts whose key an older version stored unencrypted. Only a new key can fix this.
  unprotectedKeyIds: string[];
  deleteContact: (contactId: string) => void; // Handles both contacts and groups
  updateContact: (contactId: string, updates: Partial<Contact>) => void;
  updateGroup: (
    groupId: string,
    updates: Partial<Omit<Group, "id" | "itemType">>,
  ) => Promise<boolean>;
  updateContactKey: (
    contactId: string,
    newKeyData: string,
  ) => Promise<{
    success: boolean;
    oldKey: CryptoKey | null;
    newKey: CryptoKey | null;
  }>;
}

const ContactsContext = createContext<ContactsContextType | undefined>(
  undefined,
);

export const ContactsProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const [listItems, setListItems] = useState<ContactOrGroup[]>([]);

  const [activeItem, setActiveItem] = useState<ContactOrGroup | null>(null);
  const [contactKeys, setContactKeys] = useState<Map<string, CryptoKey>>(
    new Map(),
  );
  const { toast } = useToast();
  const [isDbOpen, setIsDbOpen] = useState(false);
  // True only once stored contacts and groups have loaded. Until then nothing may be saved,
  // because that would overwrite them.
  const [isDbInitialized, setIsDbInitialized] = useState(false);
  const [unprotectedKeyIds, setUnprotectedKeyIds] = useState<string[]>([]);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const { isAuthenticated, isSecurityContextEstablished } = useAuth(); // Get auth and security status

  // Initialize DB
  useEffect(() => {
    const initializeDatabase = async () => {
      // Only initialize the main app DB if authenticated and security context is ready
      if (isAuthenticated && isSecurityContextEstablished) {
        try {
          console.log("ContactsContext: Auth and security context established, initializing main DB...");
          await db.init(); // Call init on the imported db instance
          setIsDbOpen(true);
          console.log("ContactsContext: Main DB initialized successfully.");
        } catch (error) {
          console.error("ContactsContext: Failed to initialize main database:", error);
          toast({
            title: "Database Error",
            description:
              "Could not initialize local database. Some features may not work.",
            variant: "destructive",
          });
          // isDbOpen remains false
        }
      } else {
        setIsDbOpen(false);
        console.info("ContactsContext: Main DB initialization deferred (auth or security context not ready).");
      }
    };
    initializeDatabase();
  }, [isAuthenticated, isSecurityContextEstablished, toast]); // Add dependencies

  // Load contacts and groups from IndexedDB on init
  useEffect(() => {
    if (!isDbOpen || !isAuthenticated || !isSecurityContextEstablished) {
      setIsDbInitialized(false);
      if (!isAuthenticated || !isSecurityContextEstablished) {
        console.info("ContactsContext: Load blocked, user not fully authenticated or security context not established.");
        setListItems([]); // Clear data if not fully ready
      }
      return;
    }
    console.log("ContactsContext: Loading list items as user is authenticated and security context is established.");
    let cancelled = false;
    const loadListItems = async () => {
      try {
        const storedContactsData = await db.get("contacts", "all");
        const loadedContacts: Contact[] = storedContactsData
          ? JSON.parse(storedContactsData)
          : [];

        const storedGroupsData = await db.get("groups", "all");
        const loadedGroups: Group[] = storedGroupsData
          ? JSON.parse(storedGroupsData)
          : [];

        const unprotectedIds = await db.getUnprotectedKeyIds();

        if (cancelled) return;
        setUnprotectedKeyIds(
          loadedContacts.map((c) => c.id).filter((id) => unprotectedIds.includes(id)),
        );
        setListItems([...loadedContacts, ...loadedGroups]);
        setIsDbInitialized(true);
      } catch (error) {
        console.error("Error loading list items:", error);
        toast({
          title: "Error",
          description: "Could not load your contacts and groups",
          variant: "destructive",
        });
        setListItems([]);
      }
    };

    loadListItems();
    return () => {
      cancelled = true;
    };
  }, [isDbOpen, isAuthenticated, isSecurityContextEstablished, toast]);

  // Save contacts and groups to IndexedDB whenever listItems change
  useEffect(() => {
    if (!isDbInitialized || !isAuthenticated || !isSecurityContextEstablished) {
      // Only proceed if DB is initialized and user is authenticated and security context is established
      if (listItems.length > 0) { // Only log if there was something to save
        console.info("ContactsContext: Save blocked, user not fully authenticated or security context not established.");
      }
      return;
    }
    console.log("ContactsContext: Saving list items as user is authenticated and security context is established.");
    const saveListItems = async () => {
      try {
        const currentContacts = listItems.filter(
          (item) => item.itemType === "contact",
        ) as Contact[];
        const currentGroups = listItems.filter(
          (item) => item.itemType === "group",
        ) as Group[];

        if (
          currentContacts.length > 0 ||
          listItems.some((item) => item.itemType === "contact")
        ) {
          // Save even if it becomes empty
          const contactsJson = JSON.stringify(currentContacts);
          await db.set("contacts", "all", contactsJson);
          console.log("Contacts saved successfully.");
        } else {
          await db.set("contacts", "all", JSON.stringify([])); // Save empty array if all contacts removed
          console.log(
            "No contacts to save, or all contacts removed. Saved empty array.",
          );
        }

        if (
          currentGroups.length > 0 ||
          listItems.some((item) => item.itemType === "group")
        ) {
          // Save even if it becomes empty
          const groupsJson = JSON.stringify(currentGroups);
          await db.set("groups", "all", groupsJson);
          console.log("Groups saved successfully.");
        } else {
          await db.set("groups", "all", JSON.stringify([])); // Save empty array if all groups removed
          console.log(
            "No groups to save, or all groups removed. Saved empty array.",
          );
        }
      } catch (error) {
        console.error("Failed to save list items:", error);
        toast({
          title: "Save Error",
          description: `Could not save changes to persistent storage. Error: ${error}`,
          variant: "destructive",
        });
      }
    };
    // The saveListItems function itself handles the logic for empty or populated arrays.
    // One at a time, so an older save can never finish after a newer one.
    saveQueueRef.current = saveQueueRef.current.then(saveListItems);
  }, [listItems, isDbInitialized, isAuthenticated, isSecurityContextEstablished, toast]);

  // Generate a new AES-256 key for a new contact (remains contact-specific)
  const generateContactKey = async (): Promise<string> => {
    try {
      const key = await generateAESKey();
      const exportedKey = await exportKey(key);
      return exportedKey;
    } catch (error) {
      console.error("Error generating contact key:", error);
      toast({
        title: "Error",
        description: "Could not generate encryption key",
        variant: "destructive",
      });
      return "";
    }
  };

  const addContact = async (
    name: string,
    avatar: string,
    keyData: string,
    userGeneratedKey: boolean,
  ): Promise<Contact | null> => {
    if (!isDbInitialized) {
      toast({
        title: "Database Not Ready",
        description: "Please wait a moment and try again.",
        variant: "destructive",
      });
      return null;
    }
    try {
      // Non-extractable, for the in-memory cache.
      const nonExtractableCryptoKey = await importKey(keyData);

      // Generate request IDs using the original keyData string
      const putRequestId = await generateStableRequestId(userGeneratedKey, keyData);
      const getRequestId = await generateStableRequestId(!userGeneratedKey, keyData);

      const contactId = `contact-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

      await db.set("keys", contactId, keyData); // Encrypts it

      // Create the new contact
      const newContact: Contact = {
        id: contactId,
        name,
        avatar,
        itemType: "contact",
        lastActive: new Date().toISOString(),
        userGeneratedKey,
        putRequestId,
        getRequestId,
      };

      setContactKeys((prev) => new Map(prev).set(newContact.id, nonExtractableCryptoKey));
      setListItems((prev) => [...prev, newContact]);

      return newContact;
    } catch (error) {
      console.error("Error adding contact:", error);
      toast({
        title: "Error",
        description: "Could not add contact",
        variant: "destructive",
      });
      return null;
    }
  };

  const addGroup = async (
    name: string,
    memberIds: string[],
    avatar?: string,
    groupId?: string, // Added groupId parameter
  ): Promise<Group | null> => {
    try {
      const newGroup: Group = {
        id: groupId || `group-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`, // Use provided groupId or generate new
        name,
        avatar: avatar,
        itemType: "group",
        memberIds,
      };

      setListItems((prev) => [...prev, newGroup]);
      // Persistence is handled by the useEffect watching listItems

      return newGroup;
    } catch (error) {
      console.error("Error creating group:", error);
      toast({
        title: "Error",
        description: "Could not create group.",
        variant: "destructive",
      });
      return null;
    }
  };

  // Helper function to get contact key and request IDs
  const _getContactData = async (
    contact: Contact,
  ): Promise<{ key: CryptoKey; putRequestId: string; getRequestId: string } | null> => {
    if (!isDbInitialized) {
      toast({ title: "Database Not Ready", description: "Please wait and try again.", variant: "destructive" });
      return null;
    }

    let cryptoKey: CryptoKey | null = contactKeys.get(contact.id) || null;
    const putRequestId = contact.putRequestId;
    const getRequestId = contact.getRequestId;

    // Try to get key and IDs
    if (cryptoKey && putRequestId && getRequestId) {
      return { key: cryptoKey, putRequestId, getRequestId };
    }

    // Try fetching key using contact.id if we have the IDs but missing the key in memory
    if (!cryptoKey && putRequestId && getRequestId) {
      const keyResult = await db.get("keys", contact.id).catch((error) => {
        console.error(`Could not read the key for contact ${contact.id}:`, error);
        return null;
      });
      if (keyResult && keyResult.cryptoKey) {
        cryptoKey = keyResult.cryptoKey;
        if (!contactKeys.has(contact.id)) {
          setContactKeys((prev) => new Map(prev).set(contact.id, cryptoKey!));
        }
        return { key: cryptoKey, putRequestId, getRequestId };
      }
    }

    // If we don't have the results, it is because useState is not synchronous and the state is stale.  Just return null and let the caller sort it.
    if (!cryptoKey || !putRequestId || !getRequestId) {
      console.error(`Critical: cryptoKey (${!cryptoKey}) or Request IDs (${!putRequestId || !getRequestId}) missing for contact ${contact.name} after key retrieval.`, contact);
      return null;
    }

    return { key: cryptoKey, putRequestId, getRequestId };
  };

  const getContactKey = async (contactId: string): Promise<CryptoKey | null> => {
    let cryptoKey: CryptoKey | null = contactKeys.get(contactId) || null;
    if (cryptoKey) return cryptoKey;
    const contactItem = listItems.find(
      (item): item is Contact => item.id === contactId && item.itemType === "contact",
    );
    if (!contactItem) return null;
    const contactData = await _getContactData(contactItem);
    return contactData ? contactData.key : null;
  };

  const getGetRequestId = async (contactId: string): Promise<string | null> => {
    const contactItem = listItems.find(
      (item): item is Contact => item.id === contactId && item.itemType === "contact",
    );
    if (!contactItem) return null;
    if (contactItem.getRequestId) return contactItem.getRequestId; // Prefer direct from object
    const contactData = await _getContactData(contactItem);
    return contactData ? contactData.getRequestId : null;
  };

  const getPutRequestId = async (contactId: string): Promise<string | null> => {
    const contactItem = listItems.find(
      (item): item is Contact => item.id === contactId && item.itemType === "contact",
    );
    if (!contactItem) return null;
    if (contactItem.putRequestId) return contactItem.putRequestId; // Prefer direct from object
    const contactData = await _getContactData(contactItem);
    return contactData ? contactData.putRequestId : null;
  };

  const deleteContact = async (itemId: string) => {
    // Renamed to itemId, can be contact or group
    if (!isDbInitialized) {
      toast({
        title: "Database Not Ready",
        description: "Cannot delete item. Please wait and try again.",
        variant: "destructive",
      });
      return;
    }
    const itemToDelete = listItems.find((item) => item.id === itemId);
    if (!itemToDelete) return;

    setListItems((prevListItems) => {
      let updatedListItems = prevListItems.filter((item) => item.id !== itemId);

      if (itemToDelete.itemType === "contact") {
        // Remove the contact from any groups it was a member of
        updatedListItems = updatedListItems.map((item) => {
          if (item.itemType === "group") {
            const group = item as Group;
            return {
              ...group,
              memberIds: group.memberIds.filter(
                (memberId) => memberId !== itemId,
              ),
            };
          }
          return item;
        });

        // Handle contact-specific key deletion
        const contact = itemToDelete as Contact;
        const newContactKeys = new Map(contactKeys);
        newContactKeys.delete(contact.id); // Use contact.id
        setContactKeys(newContactKeys);
        // Asynchronously delete the key from DB, don't block UI updates
        setUnprotectedKeyIds((prev) => prev.filter((id) => id !== contact.id));
        forgetSeen(contact.id).catch((error) => {
          console.error("Error deleting received-message records:", error);
        });
        db.delete("keys", contact.id).catch((error) => { // Use contact.id
          console.error("Error deleting contact key from DB:", error);
        });
      }
      // The useEffect watching listItems will persist these changes.
      return updatedListItems;
    });

    if (activeItem && activeItem.id === itemId) {
      setActiveItem(null);
    }

    toast({
      title: `${itemToDelete.itemType === "contact" ? "Contact" : "Group"} Deleted`,
      description: `${itemToDelete.name} has been removed.`,
    });
  };

  const updateContact = (contactId: string, updates: Partial<Contact>) => {
    setListItems(
      (prevListItems) =>
        prevListItems.map(
          (item) =>
            item.id === contactId && item.itemType === "contact"
              ? { ...item, ...updates } : item,
        ) as ContactOrGroup[], // Ensure the map returns the correct union type
    );

    if (activeItem && activeItem.id === contactId && activeItem.itemType === "contact") {
      setActiveItem((prev) => prev ? ({ ...prev, ...updates } as Contact) : null);
    }
  };

  const updateGroup = async (
    groupId: string,
    updates: Partial<Omit<Group, "id" | "itemType">>,
  ): Promise<boolean> => {
    if (!isDbInitialized) {
      toast({
        title: "Database Not Ready",
        description: "Cannot update group. Please wait and try again.",
        variant: "destructive",
      });
      return false;
    }
    setListItems((prevListItems) => prevListItems.map(
      (item) =>
        item.id === groupId && item.itemType === "group"
          ? { ...item, ...updates }
          : item,
    ) as ContactOrGroup[],);

    if (activeItem && activeItem.id === groupId && activeItem.itemType === "group") {
      setActiveItem((prev) => prev ? ({ ...prev, ...updates } as Group) : null);
    }
    // Persistence is handled by the useEffect watching listItems
    return true; // Assuming success if state is set, persistence handles errors
  };

  // Update the key for an existing contact
  const updateContactKey = async (
    contactId: string,
    newKeyData: string,
  ): Promise<{
    success: boolean;
    oldKey: CryptoKey | null;
    newKey: CryptoKey | null;
  }> => {
    if (!isDbInitialized) {
      toast({
        title: "Database Not Ready",
        description: "Cannot update contact key. Please wait and try again.",
        variant: "destructive",
      });
      return { success: false, oldKey: null, newKey: null };
    }
    const contactItem = listItems.find(
      (item) => item.id === contactId && item.itemType === "contact",
    );
    if (!contactItem) {
      console.error(`Contact not found for ID: ${contactId}`);
      toast({
        title: "Error",
        description: "Could not find the contact to update the key.",
        variant: "destructive",
      });
      return { success: false, oldKey: null, newKey: null };
    }
    const contact = contactItem as Contact; // Type assertion

    let oldKey: CryptoKey | null = null; // This will be non-extractable
    let newNonExtractableCryptoKey: CryptoKey | null = null;

    try {
      oldKey = await getContactKey(contactId); // Get OLD key (non-extractable) before updating

      // Import new key as non-extractable for cache and return
      newNonExtractableCryptoKey = await importKey(newKeyData);

      await db.set("keys", contact.id, newKeyData); // Encrypts it
      await forgetSeen(contact.id);
      setUnprotectedKeyIds((prev) => prev.filter((id) => id !== contact.id));

      // Update the key in memory cache with the non-extractable version
      setContactKeys((prev) => new Map(prev).set(contact.id, newNonExtractableCryptoKey!));

      // Generate new request IDs using the newKeyData string
      const newPutRequestId = await generateStableRequestId(contact.userGeneratedKey, newKeyData);
      const newGetRequestId = await generateStableRequestId(!contact.userGeneratedKey, newKeyData);

      // Update the contact object in listItems with new request IDs
      setListItems(
        (prevListItems) =>
          prevListItems.map(
            (item) =>
              item.id === contactId && item.itemType === "contact"
                ? { ...item, putRequestId: newPutRequestId, getRequestId: newGetRequestId, } : item,
          ),
      );

      if (activeItem && activeItem.id === contactId && activeItem.itemType === "contact") {
        setActiveItem(prev => prev ? ({ ...prev, putRequestId: newPutRequestId, getRequestId: newGetRequestId } as Contact) : null);
      }

      console.log(`Key updated successfully for contact ${contact.name}`);

      if (!oldKey) {
        toast({
          title: "Contact Key Set",
          description: `The encryption key for ${contact.name} has been set.`,
        });
      }
      // Message re-encryption logic (if any) is handled by the caller.
      return { success: true, oldKey, newKey: newNonExtractableCryptoKey };
    } catch (error) {
      console.error(`Error updating key for contact ${contactId}:`, error);
      toast({
        title: "Key Update Failed",
        description: "Could not import or save the new encryption key.",
        variant: "destructive",
      });
      return { success: false, oldKey, newKey: newNonExtractableCryptoKey };
    }
  };

  return (
    <ContactsContext.Provider
      value={{
        listItems,
        activeItem,
        setActiveItem,
        addContact,
        addGroup,
        getContactKey,
        getGetRequestId,
        getPutRequestId,
        generateContactKey,
        unprotectedKeyIds,
        deleteContact, // This now handles both based on itemType for deletion from listItems
        updateContact,
        updateGroup,
        updateContactKey,
      }}
    >
      {children}
    </ContactsContext.Provider>
  );
};

export const useContacts = () => {
  const context = useContext(ContactsContext);
  if (context === undefined) {
    throw new Error("useContacts must be used within a ContactsProvider");
  }
  return context;
};
